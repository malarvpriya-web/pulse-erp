/**
 * MarketingJourneys — Marketing → Journeys & Forms → Journeys.
 *
 * Author e-mail nurture sequences, enrol enquiries, and see what each person
 * actually received. The number that matters is `emails_sent` (delivered), not
 * enrolments — an enrolment can sit "active" for weeks having received
 * nothing. A sequence may auto-enrol enquiries that reach a status (database
 * trigger, migration 20261208000001). With no SMTP transport configured the
 * page says so at the top rather than showing a journey that never runs.
 *
 * Same page kit as the rest of Marketing (8 Dec 26): stat band, one table
 * (click a sequence to see its enrolments and timelines), shared dialogs.
 */
import { useState, useEffect, useCallback } from 'react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { Send, Play, Pause, Ban, AlertTriangle, Users, Clock, Route, Plus, Pencil, UserPlus, Trash2, XCircle, ListChecks } from 'lucide-react';
import { RecordDialog, StatBand, Stat } from '@/components/pulse-ui';
import SequenceEditorDialog from '../components/SequenceEditorDialog';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { MkShell, Action, Filters, Spacer, MkTable, Badge, FormDialog, Field, fmtD } from '@/features/marketing/marketingShared';

const STATES = {
  active: { text: 'Active', tone: 'ok' }, paused: { text: 'Paused', tone: 'warn' }, completed: { text: 'Completed', tone: 'info' },
  stopped: { text: 'Stopped', tone: 'muted' }, failed: { text: 'Failed', tone: 'bad' },
};
const EVENT_LABEL = {
  enrolled: 'Enrolled', sent: 'Email sent', skipped: 'Step skipped',
  condition_failed: 'Condition not met', paused: 'Paused', resumed: 'Resumed',
  completed: 'Journey finished', stopped: 'Stopped', failed: 'Send failed',
  exited_replied: 'Exited — replied', exited_goal: 'Exited — goal met',
};
// Enquiry statuses a sequence can auto-enrol at (leads.repository LEAD_STATUSES).
const ENQUIRY_STATUSES = ['New', 'Contacted', 'Qualified', 'Unqualified', 'Shelved', 'Converted'];
const trigger = (j) => (ENQUIRY_STATUSES.includes(j.trigger_stage) ? `Auto at ${j.trigger_stage}` : 'Manual');
const n = (v) => Number(v) || 0;

export default function MarketingJourneys({ embedded = false }) {
  const toast = useToast();
  const [journeys, setJourneys] = useState([]);
  const [delivery, setDelivery] = useState(null);
  const [loading, setLoading] = useState(false);
  const [denied, setDenied] = useState(false);
  const [running, setRunning] = useState(false);
  const [openJ, setOpenJ] = useState(null);             // sequence whose enrolments are shown
  const [enrollments, setEnrollments] = useState([]);
  const [enrLoading, setEnrLoading] = useState(false);
  const [timelineFor, setTimelineFor] = useState(null); // enrolment whose events are shown
  const [events, setEvents] = useState([]);
  const [editor, setEditor] = useState(null);           // null | 'create' | sequence (with steps)
  const [enrolFor, setEnrolFor] = useState(null);
  const [enrolLead, setEnrolLead] = useState('');
  const [leads, setLeads] = useState([]);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [q, setQ] = useState('');
  const [show, setShow] = useState('all');

  const load = useCallback(() => {
    setLoading(true);
    api.get('/crm/journeys')
      .then(r => { setJourneys(r.data?.data || []); setDelivery(r.data?.delivery || null); setDenied(false); })
      .catch(err => {
        if (err.response?.status === 403) { setDenied(true); setJourneys([]); }
        else toast.error(err.response?.data?.message || 'Could not load journeys');
      })
      .finally(() => setLoading(false));
  }, [toast]);
  useEffect(() => { load(); }, [load]);

  const loadEnrollments = async (id) => {
    setEnrLoading(true);
    try { const { data } = await api.get(`/crm/journeys/${id}/enrollments`, { params: { limit: 200 } }); setEnrollments(data?.data || []); }
    catch { setEnrollments([]); }
    finally { setEnrLoading(false); }
  };
  const openSequence = (j) => { setOpenJ(j); setTimelineFor(null); setEnrollments([]); loadEnrollments(j.id); };

  const openEdit = async (j) => {
    try {
      const { data } = await api.get('/crm/email-sequences');
      const seq = (data?.data || []).find(x => String(x.id) === String(j.id));
      setEditor(seq || { id: j.id, name: j.name, trigger_stage: j.trigger_stage, steps: [] });
    } catch { toast.error('Could not open the sequence'); }
  };
  const toggleActive = async (j) => {
    try { await api.put(`/crm/email-sequences/${j.id}`, { is_active: !j.is_active }); load(); }
    catch (err) { toast.error(err.response?.data?.message || 'Update failed'); }
  };
  const doDelete = async () => {
    const j = pendingDelete; setPendingDelete(null);
    try { await api.delete(`/crm/email-sequences/${j.id}`); toast.success('Sequence deleted'); load(); }
    catch (err) { toast.error(err.response?.data?.message || err.response?.data?.error || 'Delete failed'); }
  };
  const openEnrol = (j) => {
    setEnrolFor(j); setEnrolLead('');
    if (!leads.length) api.get('/crm/leads').then(r => setLeads(Array.isArray(r.data) ? r.data : (r.data?.data || []))).catch(() => setLeads([]));
  };
  const doEnrol = async () => {
    if (!enrolLead) return toast.error('Pick an enquiry');
    try {
      await api.post(`/crm/email-sequences/${enrolFor.id}/enroll`, { lead_id: parseInt(enrolLead, 10) });
      toast.success('Enrolled'); setEnrolFor(null); load(); if (openJ?.id === enrolFor.id) loadEnrollments(enrolFor.id);
    } catch (err) { toast.error(err.response?.data?.message || err.response?.data?.error || 'Enrol failed'); }
  };
  const runNow = async () => {
    setRunning(true);
    try {
      const { data } = await api.post('/crm/journeys/run');
      const t = data?.data || {};
      // Report what actually happened, separately — one "processed" number
      // would let a run that delivered nothing read as a success.
      const parts = [];
      if (t.sent) parts.push(`${t.sent} sent`);
      if (t.skipped) parts.push(`${t.skipped} skipped`);
      if (t.completed) parts.push(`${t.completed} finished`);
      if (t.exited) parts.push(`${t.exited} exited`);
      if (t.failed) parts.push(`${t.failed} failed`);
      if (!t.due) toast.success('Nothing was due to send.');
      else if (t.failed) toast.error(`${parts.join(', ')} — ${t.errors?.[0]?.reason || 'see the timeline'}`);
      else toast.success(parts.join(', ') || 'Nothing to do');
      load(); if (openJ) loadEnrollments(openJ.id);
    } catch (err) { toast.error(err.response?.data?.message || 'Run failed'); }
    finally { setRunning(false); }
  };
  const act = async (e, verb) => {
    try {
      await api.post(`/crm/journeys/enrollments/${e.id}/${verb}`, verb === 'stop' ? { reason: 'Stopped from the journeys workspace' } : {});
      toast.success(`${e.subject_name || e.email} — ${verb}d`);
      loadEnrollments(openJ.id); load();
    } catch (err) { toast.error(err.response?.data?.message || `${verb} failed`); }
  };
  const showTimeline = async (e) => {
    setTimelineFor(e); setEvents([]);
    try { const { data } = await api.get(`/crm/journeys/enrollments/${e.id}/events`); setEvents(data?.data || []); }
    catch { setEvents([]); }
  };

  const visible = journeys.filter(j => (show === 'all' || (show === 'active') === !!j.is_active)
    && (!q.trim() || String(j.name || '').toLowerCase().includes(q.trim().toLowerCase())));
  const sum = (k) => journeys.reduce((s, j) => s + n(j[k]), 0);
  const iconBtn = (title, Icon, onClick, danger) => (
    <button type="button" className={`mk-btn mk-btn--sm ${danger ? 'mk-btn--danger' : 'mk-btn--ghost'}`} title={title} aria-label={title} onClick={onClick}><Icon size={13} /></button>
  );

  return (
    <MkShell embedded={embedded} icon={Route} title="Journeys"
      subtitle="Build e-mail nurture sequences, enrol enquiries and see what each person received"
      actions={<>
        <Action icon={Plus} onClick={() => setEditor('create')} disabled={denied}>New sequence</Action>
        <Action icon={Play} primary onClick={runNow} disabled={running || denied}>{running ? 'Running…' : 'Run due steps'}</Action>
      </>}>

      {delivery && delivery.configured === false && (
        <div className="mk-error" style={{ display: 'flex', gap: 10, alignItems: 'flex-start', background: 'var(--color-warning-bg, #fffbeb)', color: 'var(--color-warning, #92400e)' }}>
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <div><strong>No mail transport is configured.</strong> {delivery.message} Enrolments stay exactly where they are — nothing is marked as sent that was not.</div>
        </div>
      )}

      {denied ? (
        <div className="mk-card"><div className="mk-empty">You do not have access to marketing journeys.</div></div>
      ) : (<>
        <StatBand cols={5}>
          <Stat index={0} icon={ListChecks} label="Active sequences" value={journeys.filter(j => j.is_active).length} loading={loading}
            sub={`${journeys.length} in all`} />
          <Stat index={1} icon={Users} tone="info" label="People in a journey" value={sum('active')} loading={loading} />
          <Stat index={2} icon={Send} tone="success" label="E-mails sent" value={sum('emails_sent')} loading={loading} />
          <Stat index={3} icon={Clock} tone="warning" label="Due now" value={sum('due_now')} loading={loading} />
          <Stat index={4} icon={XCircle} tone="danger" label="Failed" value={sum('failed')} loading={loading} />
        </StatBand>

        <Filters>
          <label>Search<input className="mk-search" value={q} onChange={e => setQ(e.target.value)} placeholder="Sequence name…" /></label>
          <label>Show
            <select value={show} onChange={e => setShow(e.target.value)}>
              <option value="all">Active and inactive</option>
              <option value="active">Active only</option>
              <option value="inactive">Inactive only</option>
            </select>
          </label>
          <Spacer />
        </Filters>

        <MkTable loading={loading} rows={visible} onOpen={openSequence}
          empty={journeys.length ? 'No sequence matches the filter.' : 'No journeys yet — create one with New sequence.'}
          cols={[
            { label: 'Sequence', strong: true, get: j => <>{j.name}{!j.is_active ? <> <Badge value="inactive" text="Inactive" /></> : null}</> },
            { label: 'Enrols', get: trigger, nowrap: true },
            { label: 'Steps', num: true, get: j => n(j.step_count) },
            { label: 'Active', num: true, get: j => n(j.active) },
            { label: 'Sent', num: true, get: j => <strong>{n(j.emails_sent)}</strong> },
            { label: 'Due now', num: true, get: j => (n(j.due_now) > 0 ? <span className="mk-warn-text">{n(j.due_now)}</span> : 0) },
            { label: 'Failed', num: true, get: j => (n(j.failed) > 0 ? <span className="mk-warn-text">{n(j.failed)}</span> : 0) },
            { label: 'Finished', num: true, get: j => n(j.completed) },
            { label: 'Last run', nowrap: true, get: j => fmtD(j.last_run_at) },
            { label: '', nowrap: true, get: j => (
              <span style={{ display: 'inline-flex', gap: 4 }}>
                <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" title="Enrol an enquiry" onClick={() => openEnrol(j)}><UserPlus size={13} /> Enrol</button>
                {iconBtn('Edit steps', Pencil, () => openEdit(j))}
                {iconBtn(j.is_active ? 'Deactivate (stops sending)' : 'Activate', j.is_active ? Pause : Play, () => toggleActive(j))}
                {iconBtn('Delete', Trash2, () => setPendingDelete(j), true)}
              </span>
            ) },
          ]} />
      </>)}

      {openJ && (
        <RecordDialog title={openJ.name} width={860} subtitle={`${trigger(openJ)} · ${n(openJ.step_count)} steps · ${n(openJ.emails_sent)} e-mails sent`}
          badge={openJ.is_active ? <Badge value="active" text="Active" /> : <Badge value="inactive" text="Inactive" />}
          fields={[]} onClose={() => setOpenJ(null)}
          actions={<>
            <button type="button" className="pulse-btn-secondary" onClick={() => openEnrol(openJ)}><UserPlus size={13} /> Enrol an enquiry</button>
            <button type="button" className="pulse-btn-secondary" onClick={() => openEdit(openJ)}><Pencil size={13} /> Edit steps</button>
            <button type="button" className="pulse-btn-primary" onClick={() => setOpenJ(null)}>Close</button>
          </>}>
          <MkTable title={`Enrolled · ${enrollments.length}`} loading={enrLoading} rows={enrollments} empty="Nobody is enrolled yet."
            cols={[
              { label: 'Recipient', get: e => <><strong>{e.subject_name || '—'}</strong><div className="mk-muted">{e.email}</div></> },
              { label: 'State', get: e => <><Badge value={e.status} text={STATES[e.status]?.text} tone={STATES[e.status]?.tone || 'muted'} />
                {e.last_error && <div className="mk-warn-text" style={{ fontWeight: 400 }}>{e.last_error} ({e.attempts} tries)</div>}</> },
              { label: 'Step', num: true, get: e => e.current_step },
              { label: 'Received', num: true, get: e => <strong>{n(e.emails_received)}</strong> },
              { label: 'Next', nowrap: true, get: e => fmtD(e.next_send_at) },
              { label: '', nowrap: true, get: e => (
                <span style={{ display: 'inline-flex', gap: 4 }}>
                  {e.status === 'active' && <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={() => act(e, 'pause')}><Pause size={12} /> Pause</button>}
                  {e.status === 'paused' && <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={() => act(e, 'resume')}><Play size={12} /> Resume</button>}
                  {['active', 'paused'].includes(e.status) && <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={() => act(e, 'stop')}><Ban size={12} /> Stop</button>}
                  <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={() => showTimeline(e)}>Timeline</button>
                </span>
              ) },
            ]} />
          {timelineFor && (
            <MkTable title={`Timeline — ${timelineFor.subject_name || timelineFor.email}`} rows={events} empty="Nothing recorded yet."
              headRight={<button type="button" className="mk-link" onClick={() => setTimelineFor(null)}>Hide</button>}
              cols={[
                { label: 'What', strong: true, get: ev => EVENT_LABEL[ev.event] || ev.event },
                { label: 'Step', num: true, get: ev => (ev.step_order != null ? ev.step_order : '—') },
                { label: 'Detail', get: ev => ev.subject || ev.detail || '—' },
                { label: 'When', nowrap: true, get: ev => fmtD(ev.created_at) },
              ]} />
          )}
        </RecordDialog>
      )}

      {editor && (
        <SequenceEditorDialog sequence={editor === 'create' ? null : editor} onClose={() => setEditor(null)}
          onSaved={() => { toast.success('Sequence saved'); load(); }} />
      )}
      {enrolFor && (
        <FormDialog title={`Enrol in ${enrolFor.name}`} width={460} onClose={() => setEnrolFor(null)} onSave={doEnrol} saveLabel="Enrol">
          <Field label="Enquiry" required full hint="Only enquiries with an e-mail. Step 1 goes on the next run, then each later step on its day.">
            <select value={enrolLead} onChange={e => setEnrolLead(e.target.value)}>
              <option value="">— Select enquiry —</option>
              {leads.filter(l => l.email).map(l => <option key={l.id} value={l.id}>{[l.iem_no, l.company_name, l.email].filter(Boolean).join(' · ')}</option>)}
            </select>
          </Field>
        </FormDialog>
      )}
      <ConfirmDialog open={!!pendingDelete} title="Delete sequence"
        message={pendingDelete ? `Delete ${pendingDelete.name}? A sequence with people still enrolled cannot be deleted — deactivate it instead.` : ''}
        confirmLabel="Delete" variant="danger" onConfirm={doDelete} onCancel={() => setPendingDelete(null)} />
    </MkShell>
  );
}
