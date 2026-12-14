import { useState, useEffect, useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { RefreshCw, Plus, FolderKanban, Check, Trash2, Download, ListTodo, Loader, AlertTriangle, CheckCircle } from 'lucide-react';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { useToast } from '@/context/ToastContext';
import api from '@/services/api/client';
import useOpenRecord from '@/hooks/useOpenRecord';
import { StatBand, Stat } from '@/components/pulse-ui';
import {
  PRIORITIES, label, withCurrent, useMarketingAccess, downloadCsv, MkShell, Action, Filters, Spacer,
  MkTable, Badge, FormDialog, Field, fmtD, d10, today,
} from '../marketingShared';

const BLANK = { campaign_id: '', title: '', assigned_to: '', due_date: '', priority: 'medium', description: '', status: 'pending' };
const TASK_STATUSES = ['pending', 'in_progress', 'completed'];
const empName = (e) => e.name || `${e.first_name || ''} ${e.last_name || ''}`.trim();

/**
 * Tasks — the first tab of Marketing → Team Work.
 * Who does what for which campaign, by when; hours come from My Timesheet.
 * Click a row to open it (edit, mark done, delete in the dialog). The figures
 * filter the list. ?campaign= pre-filters, ?open= opens a task.
 * "Overdue" is the server's flag (due before today, still open).
 */
export default function AssignTasks({ embedded = false }) {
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
  const [editor, setEditor] = useState(null);           // null | { id? }
  const [form, setForm] = useState(BLANK);
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(null);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const [tasksRes, campsRes, empsRes] = await Promise.allSettled([
        api.get('/marketing/tasks', { params: filterCamp ? { campaign_id: filterCamp } : {} }),
        api.get('/marketing/campaigns'),
        api.get('/employees'),
      ]);
      if (tasksRes.status !== 'fulfilled') setError(errMsg(tasksRes.reason, 'Tasks could not be loaded.'));
      setRows(tasksRes.status === 'fulfilled' && Array.isArray(tasksRes.value?.data) ? tasksRes.value.data : []);
      setCampaigns(campsRes.status === 'fulfilled' && Array.isArray(campsRes.value?.data) ? campsRes.value.data : []);
      const empData = empsRes.status === 'fulfilled' ? empsRes.value?.data : null;
      setEmployees(Array.isArray(empData) ? empData : Array.isArray(empData?.employees) ? empData.employees : []);
    } finally { setLoading(false); }
  }, [filterCamp]);
  useEffect(() => { load(); }, [load]);

  const stateOf = (r) => (r.is_overdue ? 'overdue' : r.status);
  const shown = useMemo(() => rows.filter(r =>
    (!filterStatus || stateOf(r) === filterStatus || (filterStatus === 'open' && r.status !== 'completed'))
    && (!filterOwner || String(r.assigned_to) === String(filterOwner))
    && (!search || [r.title, r.campaign_name, r.assigned_to_name, r.description].some(v => String(v || '').toLowerCase().includes(search.toLowerCase())))
  ), [rows, filterStatus, filterOwner, search]);
  const count = (fn) => rows.filter(fn).length;

  const open = (r) => {
    setForm(r ? {
      campaign_id: r.campaign_id || '', title: r.title || '', assigned_to: r.assigned_to || '', due_date: d10(r.due_date),
      priority: r.priority || 'medium', description: r.description || '', status: r.status || 'pending',
    } : BLANK);
    setEditor(r ? { id: r.id, row: r } : {});
  };
  useOpenRecord(rows, open);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const save = async () => {
    if (!String(form.title).trim()) return toast.error('Give the task a title');
    setSaving(true);
    try {
      if (editor?.id) await api.patch(`/marketing/tasks/${editor.id}`, form);
      else await api.post('/marketing/tasks', form);
      toast.success(editor?.id ? 'Task saved' : 'Task assigned');
      setEditor(null); load();
    } catch (e) { toast.error(errMsg(e, 'Save failed')); }
    finally { setSaving(false); }
  };
  const complete = async (id) => {
    try { await api.patch(`/marketing/tasks/${id}/complete`); toast.success('Task marked done'); setEditor(null); load(); }
    catch (e) { toast.error(errMsg(e, 'Update failed')); }
  };
  const doDelete = async () => {
    const id = pendingDelete; setPendingDelete(null);
    try { await api.delete(`/marketing/tasks/${id}`); setEditor(null); load(); }
    catch (e) { toast.error(errMsg(e, 'Delete failed')); }
  };

  const exportCsv = () => downloadCsv(`marketing-tasks-${today()}.csv`, [
    { key: 'title', label: 'Task' }, { key: 'campaign_name', label: 'Campaign' }, { key: 'assigned_to_name', label: 'Assigned to' },
    { label: 'Due', get: r => d10(r.due_date) }, { label: 'Priority', get: r => label(r.priority) },
    { label: 'Status', get: r => label(r.status) }, { label: 'Overdue', get: r => (r.is_overdue ? 'Yes' : '') },
    { key: 'hours_logged', label: 'Hours logged' }, { key: 'description', label: 'Description' },
  ], shown);

  const editing = editor?.row;
  const formReadOnly = editing ? !canEdit : !canAdd;

  return (
    <MkShell embedded={embedded} icon={FolderKanban} title="Tasks" readOnly={readOnly}
      subtitle="Campaign tasks — who does what, by when. Hours are booked to a task in My Timesheet."
      actions={<>
        <Action icon={RefreshCw} onClick={load} title="Refresh" iconOnly>Refresh</Action>
        <Action icon={Download} onClick={exportCsv} disabled={!shown.length} title="Download this list">Export</Action>
        {canAdd && <Action icon={Plus} primary onClick={() => open(null)}>Assign Task</Action>}
      </>}>

      <StatBand cols={4}>
        <Stat icon={ListTodo} label="Open" value={count(r => r.status !== 'completed')} loading={loading} onClick={() => setFilterStatus('open')} />
        <Stat icon={Loader} label="In progress" tone="info" value={count(r => r.status === 'in_progress' && !r.is_overdue)} loading={loading} onClick={() => setFilterStatus('in_progress')} />
        <Stat icon={AlertTriangle} label="Overdue" tone="danger" value={count(r => r.is_overdue)} loading={loading} onClick={() => setFilterStatus('overdue')} />
        <Stat icon={CheckCircle} label="Completed" tone="success" value={count(r => r.status === 'completed')} loading={loading} onClick={() => setFilterStatus('completed')} />
      </StatBand>

      <Filters>
        <label>Search<input className="mk-search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Task, campaign, person…" /></label>
        <label>Campaign
          <select value={filterCamp} onChange={e => setFilterCamp(e.target.value)}>
            <option value="">All campaigns</option>
            {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <label>Status
          <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)}>
            <option value="">All statuses</option>
            <option value="open">Open (not done)</option>
            {[...TASK_STATUSES, 'overdue'].map(s => <option key={s} value={s}>{label(s)}</option>)}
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
        empty={rows.length ? 'No tasks match these filters.' : 'No tasks yet — assign the first one to a campaign team member.'}
        emptyActions={!rows.length && canAdd ? <button type="button" className="pulse-btn-primary" onClick={() => open(null)}>Assign Task</button> : null}
        cols={[
          { label: 'Task', get: r => r.title || '—', strong: true, clip: true },
          { label: 'Campaign', get: r => r.campaign_name || '—', nowrap: true },
          { label: 'Assigned to', get: r => r.assigned_to_name || '—' },
          { label: 'Due', get: r => <span className={r.is_overdue ? 'mk-warn-text' : undefined}>{fmtD(r.due_date)}</span>, nowrap: true },
          { label: 'Priority', get: r => <Badge value={r.priority} /> },
          { label: 'Status', get: r => <Badge value={stateOf(r)} /> },
          { label: 'Hours', get: r => (Number(r.hours_logged) > 0 ? `${Number(r.hours_logged).toFixed(1)}h` : '—'), num: true },
        ]} />

      {editor && (
        <FormDialog title={editing ? (formReadOnly ? 'Task' : 'Edit task') : 'Assign task'} subtitle={editing?.campaign_name}
          badge={editing ? <Badge value={stateOf(editing)} /> : null}
          onClose={() => setEditor(null)} onSave={save} saving={saving} readOnly={formReadOnly}
          saveLabel={editing ? 'Save' : 'Assign Task'}
          extra={editing && <>
            {canDelete && <button type="button" className="mk-btn mk-btn--danger" onClick={() => setPendingDelete(editing.id)}><Trash2 size={13} /> Delete</button>}
            {canEdit && editing.status !== 'completed' && <button type="button" className="mk-btn mk-btn--ghost" onClick={() => complete(editing.id)}><Check size={13} /> Mark done</button>}
          </>}>
          <Field label="Task title" required full><input value={form.title} onChange={e => set('title', e.target.value)} autoFocus /></Field>
          <Field label="Campaign">
            <select value={form.campaign_id} onChange={e => set('campaign_id', e.target.value)}>
              <option value="">— None —</option>
              {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          <Field label="Assign to">
            <select value={form.assigned_to} onChange={e => set('assigned_to', e.target.value)}>
              <option value="">— Select employee —</option>
              {employees.map(e => <option key={e.id} value={e.id}>{empName(e)}</option>)}
            </select>
          </Field>
          <Field label="Due date"><input type="date" value={form.due_date} onChange={e => set('due_date', e.target.value)} /></Field>
          <Field label="Priority">
            <select value={form.priority} onChange={e => set('priority', e.target.value)}>
              {withCurrent(PRIORITIES, form.priority).map(p => <option key={p} value={p}>{label(p)}</option>)}
            </select>
          </Field>
          {editing && (
            <Field label="Status">
              <select value={form.status} onChange={e => set('status', e.target.value)}>
                {TASK_STATUSES.map(s => <option key={s} value={s}>{label(s)}</option>)}
              </select>
            </Field>
          )}
          {editing && <Field label="Hours booked"><input readOnly value={Number(editing.hours_logged) > 0 ? `${Number(editing.hours_logged).toFixed(1)}h` : '—'} /></Field>}
          <Field label="Description" full><textarea rows={3} value={form.description} onChange={e => set('description', e.target.value)} /></Field>
        </FormDialog>
      )}

      <ConfirmDialog open={!!pendingDelete} title="Delete task" message="Delete this task? Hours already booked against it are kept."
        confirmLabel="Delete" variant="danger" onConfirm={doDelete} onCancel={() => setPendingDelete(null)} />
    </MkShell>
  );
}
