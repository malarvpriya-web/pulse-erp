import { useState, useEffect, useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { RefreshCw, Plus, Truck, CheckCircle, Trash2, Download, Play, Package, Loader, AlertTriangle } from 'lucide-react';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { useToast } from '@/context/ToastContext';
import api from '@/services/api/client';
import useOpenRecord from '@/hooks/useOpenRecord';
import { StatBand, Stat } from '@/components/pulse-ui';
import {
  DELIVERABLE_TYPES, label, withCurrent, useMarketingAccess, downloadCsv, MkShell, Action, Filters, Spacer,
  MkTable, Badge, FormDialog, Field, fmtD, d10, today,
} from '../marketingShared';

const BLANK = { campaign_id: '', name: '', type: '', due_date: '', assigned_to: '', notes: '', status: 'pending' };
const STATUSES = ['pending', 'in_progress', 'delivered'];
const empName = (e) => e.name || `${e.first_name || ''} ${e.last_name || ''}`.trim();

/**
 * Deliverables — the second tab of Marketing → Team Work.
 * Brochures, ads, posts… from pending → in progress → delivered. Click a row
 * to open it (edit, start, deliver with a note, delete in the dialog). The
 * figures filter the list. ?campaign= pre-filters, ?open= opens one.
 */
export default function DeliveryTracker({ embedded = false }) {
  const [sp] = useSearchParams();
  const { readOnly, canAdd, canEdit, canDelete } = useMarketingAccess();
  const toast = useToast();
  const errMsg = (e, d) => e?.response?.data?.error || d;
  const [rows, setRows] = useState([]);
  const [campaigns, setCampaigns] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [filterCamp, setFilterCamp] = useState(() => sp.get('campaign') || '');
  const [filterStatus, setFilterStatus] = useState('');
  const [filterOwner, setFilterOwner] = useState('');
  const [editor, setEditor] = useState(null);
  const [form, setForm] = useState(BLANK);
  const [saving, setSaving] = useState(false);
  const [delivering, setDelivering] = useState(null);     // row being marked delivered
  const [deliverNotes, setDeliverNotes] = useState('');
  const [pendingDelete, setPendingDelete] = useState(null);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const [delivRes, campsRes, empsRes] = await Promise.allSettled([
        api.get('/marketing/deliverables', { params: filterCamp ? { campaign_id: filterCamp } : {} }),
        api.get('/marketing/campaigns'),
        api.get('/employees'),
      ]);
      if (delivRes.status !== 'fulfilled') setError(errMsg(delivRes.reason, 'Deliverables could not be loaded.'));
      setRows(delivRes.status === 'fulfilled' && Array.isArray(delivRes.value?.data) ? delivRes.value.data : []);
      setCampaigns(campsRes.status === 'fulfilled' && Array.isArray(campsRes.value?.data) ? campsRes.value.data : []);
      const empData = empsRes.status === 'fulfilled' ? empsRes.value?.data : null;
      setEmployees(Array.isArray(empData) ? empData : Array.isArray(empData?.employees) ? empData.employees : []);
    } finally { setLoading(false); }
  }, [filterCamp]);
  useEffect(() => { load(); }, [load]);

  const stateOf = (r) => (r.is_overdue ? 'overdue' : r.status);
  const shown = useMemo(() => rows.filter(r =>
    (!filterStatus || stateOf(r) === filterStatus || (filterStatus === 'open' && r.status !== 'delivered'))
    && (!filterOwner || String(r.assigned_to) === String(filterOwner))
    && (!search || [r.name, r.type, r.campaign_name, r.assigned_to_name, r.notes].some(v => String(v || '').toLowerCase().includes(search.toLowerCase())))
  ), [rows, filterStatus, filterOwner, search]);
  const count = (fn) => rows.filter(fn).length;

  const open = (r) => {
    setForm(r ? {
      campaign_id: r.campaign_id || '', name: r.name || '', type: r.type || '', due_date: d10(r.due_date),
      assigned_to: r.assigned_to || '', notes: r.notes || '', status: r.status || 'pending',
    } : BLANK);
    setEditor(r ? { id: r.id, row: r } : {});
  };
  useOpenRecord(rows, open);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const save = async () => {
    if (!String(form.name).trim()) return toast.error('Give the deliverable a name');
    setSaving(true);
    try {
      if (editor?.id) await api.patch(`/marketing/deliverables/${editor.id}`, form);
      else await api.post('/marketing/deliverables', form);
      toast.success(editor?.id ? 'Deliverable saved' : 'Deliverable added');
      setEditor(null); load();
    } catch (e) { toast.error(errMsg(e, 'Save failed')); }
    finally { setSaving(false); }
  };
  const start = async (id) => {
    try { await api.patch(`/marketing/deliverables/${id}`, { status: 'in_progress' }); toast.success('Marked in progress'); setEditor(null); load(); }
    catch (e) { toast.error(errMsg(e, 'Update failed')); }
  };
  const deliver = async () => {
    setSaving(true);
    try {
      await api.patch(`/marketing/deliverables/${delivering.id}/deliver`, { notes: deliverNotes });
      toast.success('Marked delivered'); setDelivering(null); setEditor(null); load();
    } catch (e) { toast.error(errMsg(e, 'Update failed')); }
    finally { setSaving(false); }
  };
  const doDelete = async () => {
    const id = pendingDelete; setPendingDelete(null);
    try { await api.delete(`/marketing/deliverables/${id}`); setEditor(null); load(); }
    catch (e) { toast.error(errMsg(e, 'Delete failed')); }
  };

  const exportCsv = () => downloadCsv(`marketing-deliverables-${today()}.csv`, [
    { key: 'name', label: 'Deliverable' }, { label: 'Type', get: r => label(r.type) }, { key: 'campaign_name', label: 'Campaign' },
    { key: 'assigned_to_name', label: 'Assigned to' }, { label: 'Due', get: r => d10(r.due_date) },
    { label: 'Status', get: r => label(r.status) }, { label: 'Overdue', get: r => (r.is_overdue ? 'Yes' : '') },
    { label: 'Delivered on', get: r => d10(r.delivered_at) }, { key: 'notes', label: 'Notes' },
  ], shown);

  const editing = editor?.row;
  const formReadOnly = editing ? !canEdit : !canAdd;

  return (
    <MkShell embedded={embedded} icon={Truck} title="Deliverables" readOnly={readOnly}
      subtitle="Campaign deliverables — brochures, ads, posts — from pending to delivered"
      actions={<>
        <Action icon={RefreshCw} onClick={load} title="Refresh" iconOnly>Refresh</Action>
        <Action icon={Download} onClick={exportCsv} disabled={!shown.length} title="Download this list">Export</Action>
        {canAdd && <Action icon={Plus} primary onClick={() => open(null)}>Add Deliverable</Action>}
      </>}>

      <StatBand cols={4}>
        <Stat icon={Package} label="Not delivered" value={count(r => r.status !== 'delivered')} loading={loading} onClick={() => setFilterStatus('open')} />
        <Stat icon={Loader} label="In progress" tone="info" value={count(r => r.status === 'in_progress' && !r.is_overdue)} loading={loading} onClick={() => setFilterStatus('in_progress')} />
        <Stat icon={AlertTriangle} label="Overdue" tone="danger" value={count(r => r.is_overdue)} loading={loading} onClick={() => setFilterStatus('overdue')} />
        <Stat icon={CheckCircle} label="Delivered" tone="success" value={count(r => r.status === 'delivered')} loading={loading} onClick={() => setFilterStatus('delivered')} />
      </StatBand>

      <Filters>
        <label>Search<input className="mk-search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Name, type, campaign…" /></label>
        <label>Campaign
          <select value={filterCamp} onChange={e => setFilterCamp(e.target.value)}>
            <option value="">All campaigns</option>
            {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <label>Status
          <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)}>
            <option value="">All statuses</option>
            <option value="open">Not delivered</option>
            {[...STATUSES, 'overdue'].map(s => <option key={s} value={s}>{label(s)}</option>)}
          </select>
        </label>
        <label>Assignee
          <select value={filterOwner} onChange={e => setFilterOwner(e.target.value)}>
            <option value="">Everyone</option>
            {employees.map(e => <option key={e.id} value={e.id}>{empName(e)}</option>)}
          </select>
        </label>
        <Spacer />
        {(search || filterCamp || filterStatus || filterOwner) && (
          <button type="button" className="mk-btn mk-btn--ghost" onClick={() => { setSearch(''); setFilterCamp(''); setFilterStatus(''); setFilterOwner(''); }}>Clear filters</button>
        )}
      </Filters>

      <MkTable loading={loading} error={error} rows={shown} onOpen={open}
        empty={rows.length ? 'No deliverables match these filters.' : 'No deliverables yet — add one to track it to delivery.'}
        emptyActions={!rows.length && canAdd ? <button type="button" className="pulse-btn-primary" onClick={() => open(null)}>Add Deliverable</button> : null}
        cols={[
          { label: 'Deliverable', get: r => r.name || '—', strong: true, clip: true },
          { label: 'Type', get: r => label(r.type) || '—' },
          { label: 'Campaign', get: r => r.campaign_name || '—', nowrap: true },
          { label: 'Assigned to', get: r => r.assigned_to_name || '—' },
          { label: 'Due', get: r => <span className={r.is_overdue ? 'mk-warn-text' : undefined}>{fmtD(r.due_date)}</span>, nowrap: true },
          { label: 'Status', get: r => <Badge value={stateOf(r)} /> },
          { label: 'Delivered', get: r => fmtD(r.delivered_at), nowrap: true },
        ]} />

      {editor && (
        <FormDialog title={editing ? (formReadOnly ? 'Deliverable' : 'Edit deliverable') : 'Add deliverable'} subtitle={editing?.campaign_name}
          badge={editing ? <Badge value={stateOf(editing)} /> : null}
          onClose={() => setEditor(null)} onSave={save} saving={saving} readOnly={formReadOnly}
          saveLabel={editing ? 'Save' : 'Add Deliverable'}
          extra={editing && <>
            {canDelete && <button type="button" className="mk-btn mk-btn--danger" onClick={() => setPendingDelete(editing.id)}><Trash2 size={13} /> Delete</button>}
            {canEdit && editing.status === 'pending' && <button type="button" className="mk-btn mk-btn--ghost" onClick={() => start(editing.id)}><Play size={13} /> Start work</button>}
            {canEdit && editing.status !== 'delivered' && <button type="button" className="mk-btn mk-btn--ghost" onClick={() => { setDeliverNotes(''); setDelivering(editing); }}><CheckCircle size={13} /> Mark delivered</button>}
          </>}>
          <Field label="Name" required full><input value={form.name} onChange={e => set('name', e.target.value)} autoFocus /></Field>
          <Field label="Type">
            <select value={form.type} onChange={e => set('type', e.target.value)}>
              <option value="">— Select —</option>
              {withCurrent(DELIVERABLE_TYPES, form.type).map(t => <option key={t} value={t}>{label(t)}{DELIVERABLE_TYPES.includes(t) ? '' : ' (old value)'}</option>)}
            </select>
          </Field>
          <Field label="Due date"><input type="date" value={form.due_date} onChange={e => set('due_date', e.target.value)} /></Field>
          <Field label="Campaign">
            <select value={form.campaign_id} onChange={e => set('campaign_id', e.target.value)}>
              <option value="">— None —</option>
              {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          <Field label="Assigned to">
            <select value={form.assigned_to} onChange={e => set('assigned_to', e.target.value)}>
              <option value="">— Select employee —</option>
              {employees.map(e => <option key={e.id} value={e.id}>{empName(e)}</option>)}
            </select>
          </Field>
          {editing && (
            <Field label="Status">
              <select value={form.status} onChange={e => set('status', e.target.value)}>
                {STATUSES.map(s => <option key={s} value={s}>{label(s)}</option>)}
              </select>
            </Field>
          )}
          {editing?.delivered_at && <Field label="Delivered on"><input readOnly value={fmtD(editing.delivered_at)} /></Field>}
          <Field label="Notes" full><textarea rows={2} value={form.notes} onChange={e => set('notes', e.target.value)} /></Field>
        </FormDialog>
      )}

      {delivering && (
        <FormDialog title="Mark as delivered" subtitle={delivering.name} width={460}
          onClose={() => setDelivering(null)} onSave={deliver} saving={saving} saveLabel="Confirm delivered">
          <Field label="Delivery notes" full hint="Optional — where it went, version, link…">
            <textarea rows={3} value={deliverNotes} onChange={e => setDeliverNotes(e.target.value)} autoFocus />
          </Field>
        </FormDialog>
      )}

      <ConfirmDialog open={!!pendingDelete} title="Delete deliverable" message="Delete this deliverable?"
        confirmLabel="Delete" variant="danger" onConfirm={doDelete} onCancel={() => setPendingDelete(null)} />
    </MkShell>
  );
}
