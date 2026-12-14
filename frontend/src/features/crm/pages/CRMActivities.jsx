/**
 * CRM → Activities — the one log of calls, meetings, notes and follow-ups.
 *
 * Rebuilt 8 Dec 26 (CRM fix-all):
 *  - time no longer moves 5 h 30 m on every edit (the form showed UTC and saved
 *    it back as India time)
 *  - a field can be cleared (the server ignored an emptied description)
 *  - the form has contact, status (planned / completed / cancelled) and next
 *    follow-up; "Follow-ups due" lists what is due today or overdue
 *  - filters: type, status, person, date range, linked record; paging
 *  - the customer fills in from the enquiry / deal / contact
 *  - view-only users see no Add / Edit / Delete
 * Sales → Enablement → Calendar shows the same log as a calendar.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Contact, Plus, Download, RefreshCw } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import useOpenRecord from '@/hooks/useOpenRecord';
import {
  CrmShell, Action, Filters, Spacer, Badge, MkTable, FormDialog, Field, useCrmAccess,
  toLocalInput, fromLocalInput, fmtDT, fmtD, d10, downloadCsv, errText, Pager, label,
} from '../crmShared';

export const ACTIVITY_TYPES = [
  { value: 'call', label: 'Call' }, { value: 'meeting', label: 'Meeting' }, { value: 'email', label: 'E-mail' },
  { value: 'task', label: 'Task' }, { value: 'note', label: 'Note' }, { value: 'demo', label: 'Demo' },
  { value: 'follow_up', label: 'Follow-up' }, { value: 'proposal', label: 'Proposal' }, { value: 'visit', label: 'Visit' },
];
const STATUSES = ['planned', 'completed', 'cancelled'];
const STATUS_TONE = { planned: 'info', completed: 'ok', cancelled: 'muted' };
const typeLabel = v => ACTIVITY_TYPES.find(t => t.value === v)?.label || label(v) || 'Activity';
const PER = 50;
const arr = d => (Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : Array.isArray(d?.accounts) ? d.accounts
  : Array.isArray(d?.contacts) ? d.contacts : Array.isArray(d?.employees) ? d.employees : []);

const blank = () => ({
  activity_type: 'call', status: 'completed', subject: '', description: '',
  activity_date: toLocalInput(new Date()), duration_mins: '', next_followup_date: '',
  lead_id: '', opportunity_id: '', account_id: '', contact_id: '', performed_by: '',
});

export default function CRMActivities({ embedded }) {
  const toast = useToast();
  const { readOnly, canAdd, canEdit, canDelete } = useCrmAccess();
  const [sp] = useSearchParams();
  const [tab, setTab] = useState(sp.get('due') === 'due' ? 'due' : 'all');
  const [f, setF] = useState({
    type: '', status: '', performed_by: '', from: '', to: '', search: '', linked: '',
    lead_id: sp.get('lead_id') || '', opportunity_id: sp.get('opportunity_id') || '', account_id: sp.get('account_id') || '',
  });
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ activities: [], total: 0, counts: {} });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [opts, setOpts] = useState({ leads: [], opps: [], accounts: [], contacts: [], people: [] });
  const [dialog, setDialog] = useState(null);   // null | { form, id? }
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(null);

  const set = (k, v) => { setF(p => ({ ...p, [k]: v })); setPage(1); };

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const params = { limit: PER, offset: (page - 1) * PER };
      Object.entries(f).forEach(([k, v]) => { if (v) params[k] = v; });
      if (tab === 'due') params.due = 'due';
      if (tab === 'planned') params.status = 'planned';
      const r = await api.get('/crm/activities', { params });
      setData({ activities: r.data?.activities || [], total: r.data?.total || 0, counts: r.data?.counts || {} });
    } catch (e) { setError(errText(e, 'Could not load activities')); }
    finally { setLoading(false); }
  }, [f, page, tab]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    Promise.allSettled([api.get('/crm/leads'), api.get('/crm/opportunities'), api.get('/crm/accounts'), api.get('/crm/contacts'), api.get('/employees')])
      .then(([l, o, a, c, e]) => setOpts({
        leads: l.status === 'fulfilled' ? arr(l.value.data) : [],
        opps: o.status === 'fulfilled' ? arr(o.value.data) : [],
        accounts: a.status === 'fulfilled' ? arr(a.value.data) : [],
        contacts: c.status === 'fulfilled' ? arr(c.value.data) : [],
        people: e.status === 'fulfilled' ? arr(e.value.data) : [],
      }));
  }, []);

  const openRow = useCallback((a) => setDialog({
    id: a.id, row: a,
    form: {
      activity_type: a.activity_type || 'note', status: a.status || 'completed', subject: a.subject || '',
      description: a.description || '', activity_date: toLocalInput(a.activity_date), duration_mins: a.duration_mins ?? '',
      next_followup_date: d10(a.next_followup_date), lead_id: a.lead_id || '', opportunity_id: a.opportunity_id || '',
      account_id: a.account_id || '', contact_id: a.contact_id || '', performed_by: a.performed_by || '',
    },
  }), []);
  useOpenRecord(data.activities, openRow);

  const save = async () => {
    const fm = dialog.form;
    if (!fm.activity_type) { toast.error('Choose a type'); return; }
    setSaving(true);
    try {
      const body = { ...fm, activity_date: fromLocalInput(fm.activity_date) };
      if (dialog.id) await api.put(`/crm/activities/${dialog.id}`, body);
      else await api.post('/crm/activities', body);
      toast.success(dialog.id ? 'Activity updated' : 'Activity logged');
      setDialog(null); load();
    } catch (e) { toast.error(errText(e, 'Could not save the activity')); }
    finally { setSaving(false); }
  };
  const markDone = async (a) => {
    try { await api.put(`/crm/activities/${a.id}`, { status: 'completed' }); toast.success('Marked completed'); setDialog(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not update')); }
  };
  const remove = async () => {
    const id = pendingDelete; setPendingDelete(null);
    try { await api.delete(`/crm/activities/${id}`); toast.success('Activity deleted'); setDialog(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not delete')); }
  };

  const linkedTo = a => [a.lead_name && `Enquiry: ${a.iem_no || a.lead_name}`, a.opportunity_name && `Deal: ${a.opportunity_name}`,
    a.account_name && `Customer: ${a.account_name}`, a.contact_name && `Contact: ${a.contact_name}`].filter(Boolean);
  const todayStr = new Date().toLocaleDateString('en-CA');
  const cols = [
    { label: 'When', nowrap: true, get: a => fmtDT(a.activity_date) },
    { label: 'Type', get: a => typeLabel(a.activity_type) },
    { label: 'Subject', strong: true, clip: true, get: a => a.subject || '—' },
    { label: 'Linked to', clip: true, get: a => linkedTo(a).join(' · ') || <span className="mk-muted">Not linked</span> },
    { label: 'By', get: a => a.performed_by_name || '—' },
    { label: 'Status', get: a => <Badge value={a.status} tone={STATUS_TONE[a.status]} /> },
    { label: 'Next follow-up', nowrap: true, get: a => (a.next_followup_date
      ? <span className={d10(a.next_followup_date) <= todayStr && a.status !== 'cancelled' ? 'mk-warn-text' : undefined}>{fmtD(a.next_followup_date)}</span> : '—') },
  ];

  const exportCsv = () => downloadCsv(`activities_${todayStr}.csv`, [
    { label: 'When', get: a => fmtDT(a.activity_date) }, { label: 'Type', get: a => typeLabel(a.activity_type) },
    { key: 'subject', label: 'Subject' }, { key: 'description', label: 'Notes' }, { label: 'Linked to', get: a => linkedTo(a).join(' | ') },
    { key: 'performed_by_name', label: 'By' }, { key: 'status', label: 'Status' }, { label: 'Next follow-up', get: a => d10(a.next_followup_date) },
  ], data.activities);

  const fm = dialog?.form;
  const setFm = (k, v) => setDialog(d => ({ ...d, form: { ...d.form, [k]: v } }));
  const contactsFor = useMemo(() => (fm?.account_id ? opts.contacts.filter(c => String(c.account_id) === String(fm.account_id)) : opts.contacts), [fm?.account_id, opts.contacts]);
  const personName = p => p.name || [p.first_name, p.last_name].filter(Boolean).join(' ') || `#${p.id}`;
  const editable = dialog && (dialog.id ? canEdit : canAdd);

  return (
    <CrmShell embedded={embedded} icon={Contact} title="Activities" readOnly={readOnly}
      subtitle="Every call, meeting, note and follow-up, on the enquiry, deal or customer it belongs to"
      actions={<>
        <Action icon={RefreshCw} onClick={load} title="Refresh">Refresh</Action>
        <Action icon={Download} onClick={exportCsv} disabled={!data.activities.length}>CSV</Action>
        {canAdd && <Action icon={Plus} primary onClick={() => setDialog({ form: blank() })}>Log activity</Action>}
      </>}>

      <div className="mk-chips" style={{ marginBottom: 12 }}>
        {[['all', `All (${data.counts.total ?? 0})`], ['due', `Follow-ups due (${data.counts.due ?? 0})`], ['planned', `Planned (${data.counts.planned ?? 0})`]].map(([k, t]) => (
          <button key={k} type="button" className={`mk-btn ${tab === k ? 'mk-btn--primary' : 'mk-btn--ghost'} mk-btn--sm`} onClick={() => { setTab(k); setPage(1); }}>{t}</button>
        ))}
      </div>

      <Filters>
        <label>Search<input className="mk-search" value={f.search} onChange={e => set('search', e.target.value)} placeholder="Subject, notes, customer, deal…" /></label>
        <label>Type<select value={f.type} onChange={e => set('type', e.target.value)}><option value="">All</option>{ACTIVITY_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}</select></label>
        {tab !== 'planned' && <label>Status<select value={f.status} onChange={e => set('status', e.target.value)}><option value="">All</option>{STATUSES.map(s => <option key={s} value={s}>{label(s)}</option>)}</select></label>}
        <label>Person<select value={f.performed_by} onChange={e => set('performed_by', e.target.value)}><option value="">Everyone</option>{opts.people.map(p => <option key={p.id} value={p.id}>{personName(p)}</option>)}</select></label>
        <label>Customer<select value={f.account_id} onChange={e => set('account_id', e.target.value)}><option value="">All</option>{opts.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        <label>Deal<select value={f.opportunity_id} onChange={e => set('opportunity_id', e.target.value)}><option value="">All</option>{opts.opps.map(o => <option key={o.id} value={o.id}>{o.opportunity_name}</option>)}</select></label>
        <label>From<input type="date" value={f.from} onChange={e => set('from', e.target.value)} /></label>
        <label>To<input type="date" value={f.to} onChange={e => set('to', e.target.value)} /></label>
        <label>Linked<select value={f.linked} onChange={e => set('linked', e.target.value)}><option value="">Any</option><option value="none">Not linked to anything</option></select></label>
        <Spacer />
      </Filters>

      <MkTable cols={cols} rows={data.activities} loading={loading} error={error} onOpen={openRow}
        empty={tab === 'due' ? 'No follow-ups due. Nice.' : 'No activities match these filters.'}
        emptyActions={canAdd && tab === 'all' && <button type="button" className="mk-btn mk-btn--primary" onClick={() => setDialog({ form: blank() })}>Log the first activity</button>} />
      <Pager page={page} pages={Math.ceil(data.total / PER)} total={data.total} onPage={setPage} />

      {dialog && (
        <FormDialog title={dialog.id ? (dialog.row?.subject || typeLabel(fm.activity_type)) : 'Log activity'}
          subtitle={dialog.id ? `${typeLabel(dialog.row?.activity_type)} · ${fmtDT(dialog.row?.activity_date)}${dialog.row?.performed_by_name ? ` · ${dialog.row.performed_by_name}` : ''}` : 'Linked to an enquiry, deal, customer or contact'}
          onClose={() => setDialog(null)} onSave={save} saving={saving} readOnly={!editable}
          extra={dialog.id && <>
            {canDelete && <button type="button" className="mk-btn mk-btn--danger" onClick={() => setPendingDelete(dialog.id)}>Delete</button>}
            {canEdit && dialog.row?.status === 'planned' && <button type="button" className="pulse-btn-secondary" onClick={() => markDone(dialog.row)}>Mark completed</button>}
          </>}>
          <Field label="Type" required>
            <select value={fm.activity_type} onChange={e => setFm('activity_type', e.target.value)}>
              {ACTIVITY_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
              {!ACTIVITY_TYPES.some(t => t.value === fm.activity_type) && <option value={fm.activity_type}>{typeLabel(fm.activity_type)}</option>}
            </select>
          </Field>
          <Field label="Status">
            <select value={fm.status} onChange={e => setFm('status', e.target.value)}>{STATUSES.map(s => <option key={s} value={s}>{label(s)}</option>)}</select>
          </Field>
          <Field label="Subject" full><input value={fm.subject} onChange={e => setFm('subject', e.target.value)} placeholder="What was it about?" /></Field>
          <Field label="When"><input type="datetime-local" value={fm.activity_date} onChange={e => setFm('activity_date', e.target.value)} /></Field>
          <Field label="Duration (minutes)"><input type="number" min="0" max="1440" value={fm.duration_mins} onChange={e => setFm('duration_mins', e.target.value)} /></Field>
          <Field label="Enquiry">
            <select value={fm.lead_id} onChange={e => setFm('lead_id', e.target.value)}>
              <option value="">None</option>{opts.leads.map(l => <option key={l.id} value={l.id}>{[l.iem_no, l.company_name].filter(Boolean).join(' · ')}</option>)}
            </select>
          </Field>
          <Field label="Deal">
            <select value={fm.opportunity_id} onChange={e => setFm('opportunity_id', e.target.value)}>
              <option value="">None</option>{opts.opps.map(o => <option key={o.id} value={o.id}>{o.opportunity_name}</option>)}
            </select>
          </Field>
          <Field label="Customer" hint="Left empty, it is taken from the deal, contact or enquiry">
            <select value={fm.account_id} onChange={e => setFm('account_id', e.target.value)}>
              <option value="">From the deal / enquiry</option>{opts.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </Field>
          <Field label="Contact">
            <select value={fm.contact_id} onChange={e => setFm('contact_id', e.target.value)}>
              <option value="">None</option>{contactsFor.map(c => <option key={c.id} value={c.id}>{[c.first_name, c.last_name].filter(Boolean).join(' ')}{c.account_name ? ` · ${c.account_name}` : ''}</option>)}
            </select>
          </Field>
          <Field label="Done by">
            <select value={fm.performed_by} onChange={e => setFm('performed_by', e.target.value)}>
              <option value="">Me</option>{opts.people.map(p => <option key={p.id} value={p.id}>{personName(p)}</option>)}
            </select>
          </Field>
          <Field label="Next follow-up"><input type="date" value={fm.next_followup_date} onChange={e => setFm('next_followup_date', e.target.value)} /></Field>
          <Field label="Notes" full><textarea rows={4} value={fm.description} onChange={e => setFm('description', e.target.value)} placeholder="Outcome, next steps…" /></Field>
        </FormDialog>
      )}

      <ConfirmDialog open={pendingDelete !== null} title="Delete this activity?" message="It is removed from the record's trail." confirmLabel="Delete"
        variant="danger" onConfirm={remove} onCancel={() => setPendingDelete(null)} />
    </CrmShell>
  );
}
