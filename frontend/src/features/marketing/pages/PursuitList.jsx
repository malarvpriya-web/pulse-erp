import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  RefreshCw, Plus, Trash2, Megaphone, UserPlus, Phone, Lock, Download, Upload, FileDown,
  Target, PhoneCall, Handshake, CheckCircle, XCircle,
} from 'lucide-react';
import { useToast } from '@/context/ToastContext';
import api from '@/services/api/client';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import useOpenRecord from '@/hooks/useOpenRecord';
import { RecordDialog, StatBand, Stat } from '@/components/pulse-ui';
import {
  PRIORITIES, label, withCurrent, useMarketingAccess, downloadCsv, parseCsv, MkShell, Action, Filters, Spacer,
  MkTable, Badge, FormDialog, Field, today,
} from '../marketingShared';

const PIPELINE = [
  ['targeted', Target, 'neutral'], ['contacted', PhoneCall, 'info'], ['engaged', Handshake, 'primary'],
  ['converted', CheckCircle, 'success'], ['dropped', XCircle, 'danger'],
];
const STAGE_TONE = { targeted: 'muted', contacted: 'info', engaged: 'purple', converted: 'ok', dropped: 'bad' };

// priority '' → the server applies Marketing Settings → default pursuit priority.
const BLANK = { account_id: '', account_name: '', campaign_id: '', priority: '', assigned_to: '', notes: '', status: 'targeted' };

// Calls, meetings and e-mails go into the ONE activity log (crm_activities) —
// the same rows CRM → Activities, the enquiry's trail and the Sales Calendar
// show. Once the account is an enquiry its status lives in CRM only (7 Dec 26).
const ACT_TYPES = [['call', 'Call'], ['meeting', 'Meeting'], ['email', 'E-mail'], ['visit', 'Visit'], ['whatsapp', 'WhatsApp'], ['note', 'Note']];
const nowLocal = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const BLANK_ACT = () => ({ activity_type: 'call', activity_date: nowLocal(), duration_mins: '', description: '', next_followup_date: '' });
const fmtWhen = d => d ? new Date(d).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const empName = (e) => e.name || `${e.first_name || ''} ${e.last_name || ''}`.trim();
const nameOf = (r) => r.display_account_name || r.account_name || '—';

/**
 * Target Accounts — Marketing → Target Accounts.
 * Accounts a campaign is going after: targeted → contacted → engaged, then
 * handed to CRM as an enquiry ("converted" — its status then lives in CRM).
 * The stage figures filter the list; click a row to open it (edit, stage,
 * call log, create enquiry, delete). CSV import / export. ?campaign=
 * pre-filters, ?open= opens a row.
 */
export default function PursuitList() {
  const navigate = useNavigate();
  const [sp] = useSearchParams();
  const { readOnly, canAdd, canEdit, canDelete } = useMarketingAccess();
  const toast = useToast();
  const errMsg = (e, d) => e?.response?.data?.error || d;
  const fileRef = useRef(null);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState(null);
  const [rows, setRows] = useState([]);
  const [campaigns, setCampaigns] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  const [filterCamp, setFilterCamp] = useState(() => sp.get('campaign') || '');
  const [filterPriority, setFilterPriority] = useState('');
  const [filterOwner, setFilterOwner] = useState('');
  const [editor, setEditor] = useState(null);
  const [form, setForm] = useState(BLANK);
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [actFor, setActFor] = useState(null);           // the target account whose call log is open
  const [acts, setActs] = useState([]);
  const [actsLoading, setActsLoading] = useState(false);
  const [actForm, setActForm] = useState(BLANK_ACT());
  const [actSaving, setActSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const [listRes, campsRes, empsRes, accRes] = await Promise.allSettled([
        api.get('/marketing/pursuit-list', { params: filterCamp ? { campaign_id: filterCamp } : {} }),
        api.get('/marketing/campaigns'),
        api.get('/employees'),
        api.get('/crm/accounts'),
      ]);
      if (listRes.status !== 'fulfilled') setError(errMsg(listRes.reason, 'Target accounts could not be loaded.'));
      setRows(listRes.status === 'fulfilled' && Array.isArray(listRes.value?.data) ? listRes.value.data : []);
      setCampaigns(campsRes.status === 'fulfilled' && Array.isArray(campsRes.value?.data) ? campsRes.value.data : []);
      const empData = empsRes.status === 'fulfilled' ? empsRes.value?.data : null;
      setEmployees(Array.isArray(empData) ? empData : Array.isArray(empData?.employees) ? empData.employees : []);
      const accData = accRes.status === 'fulfilled' ? accRes.value?.data : null;
      setAccounts(Array.isArray(accData) ? accData : Array.isArray(accData?.accounts) ? accData.accounts : Array.isArray(accData?.data) ? accData.data : []);
    } finally { setLoading(false); }
  }, [filterCamp]);
  useEffect(() => { load(); }, [load]);

  const shown = useMemo(() => rows.filter(r =>
    (!filterStatus || r.status === filterStatus)
    && (!filterPriority || r.priority === filterPriority)
    && (!filterOwner || String(r.assigned_to) === String(filterOwner))
    && (!search || [nameOf(r), r.campaign_name, r.assigned_to_name, r.notes, r.lead_iem_no].some(v => String(v || '').toLowerCase().includes(search.toLowerCase())))
  ), [rows, filterStatus, filterPriority, filterOwner, search]);

  const open = (r) => {
    setForm(r ? {
      account_id: r.account_id || '', account_name: r.account_id ? '' : nameOf(r) === '—' ? '' : nameOf(r),
      campaign_id: r.campaign_id || '', priority: r.priority || 'medium', assigned_to: r.assigned_to || '',
      notes: r.notes || '', status: r.status || 'targeted',
    } : BLANK);
    setEditor(r ? { id: r.id, row: r } : {});
  };
  useOpenRecord(rows, open);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const save = async () => {
    if (!form.account_id && !String(form.account_name || '').trim()) return toast.error('Pick an account or type the company name');
    setSaving(true);
    try {
      const body = { ...form };
      // Once handed to CRM the stage is CRM's; "converted" comes only from Create enquiry.
      if (!editor?.id || editor.row?.lead_id) delete body.status;
      if (editor?.id) await api.patch(`/marketing/pursuit-list/${editor.id}`, body);
      else await api.post('/marketing/pursuit-list', body);
      toast.success(editor?.id ? 'Target account saved' : 'Target account added');
      setEditor(null); load();
    } catch (e) { toast.error(errMsg(e, 'Save failed')); }
    finally { setSaving(false); }
  };
  const doDelete = async () => {
    const id = pendingDelete; setPendingDelete(null);
    try { await api.delete(`/marketing/pursuit-list/${id}`); setEditor(null); load(); }
    catch (e) { toast.error(errMsg(e, 'Delete failed')); }
  };
  // Hand the account to CRM as an enquiry carrying this campaign.
  const createEnquiry = async (r) => {
    try {
      const { data } = await api.post(`/marketing/pursuit-list/${r.id}/create-lead`);
      toast.success(`Enquiry ${data?.lead?.iem_no || ''} created in CRM`);
      setEditor(null); load();
    } catch (e) { toast.error(errMsg(e, 'Could not create the enquiry')); }
  };

  const openLog = async (r) => {
    setActFor(r); setActForm(BLANK_ACT()); setActs([]); setActsLoading(true);
    try { const { data } = await api.get(`/marketing/pursuit-list/${r.id}/activities`); setActs(Array.isArray(data) ? data : []); }
    catch (e) { toast.error(errMsg(e, 'Could not load the call log')); }
    finally { setActsLoading(false); }
  };
  const saveActivity = async () => {
    if (!String(actForm.description).trim()) return toast.error('Say what happened');
    setActSaving(true);
    try {
      await api.post(`/marketing/pursuit-list/${actFor.id}/activities`, {
        ...actForm,
        activity_date: actForm.activity_date ? new Date(actForm.activity_date).toISOString() : undefined,
        duration_mins: actForm.duration_mins || null, next_followup_date: actForm.next_followup_date || null,
      });
      toast.success('Logged');
      const { data } = await api.get(`/marketing/pursuit-list/${actFor.id}/activities`);
      setActs(Array.isArray(data) ? data : []);
      setActForm(BLANK_ACT());
      load();
    } catch (e) { toast.error(errMsg(e, 'Could not log it')); }
    finally { setActSaving(false); }
  };

  const exportCsv = () => downloadCsv(`target-accounts-${today()}.csv`, [
    { label: 'Account', get: nameOf }, { key: 'campaign_name', label: 'Campaign' },
    { label: 'Status', get: r => label(r.status) }, { label: 'Priority', get: r => label(r.priority) },
    { key: 'assigned_to_name', label: 'Owner' }, { key: 'activity_count', label: 'Calls / meetings' },
    { label: 'Last contact', get: r => (r.last_activity_at ? String(r.last_activity_at).slice(0, 10) : '') },
    { key: 'lead_iem_no', label: 'Enquiry' }, { key: 'lead_status', label: 'Enquiry status' }, { key: 'notes', label: 'Notes' },
  ], shown);
  const downloadTemplate = () => downloadCsv('target-accounts-template.csv', [
    { key: 'account', label: 'account' }, { key: 'campaign', label: 'campaign' }, { key: 'priority', label: 'priority' },
    { key: 'owner', label: 'owner' }, { key: 'notes', label: 'notes' },
  ], [{ account: 'Example Industries Pvt Ltd', campaign: campaigns[0]?.campaign_code || campaigns[0]?.name || '', priority: 'high', owner: '', notes: 'Met at trade show' }]);
  const importFile = async (file) => {
    if (!file) return;
    setImporting(true);
    try {
      const rowsIn = parseCsv(await file.text())
        .map(r => ({ account: r.account || r['account name'] || r.company || '', campaign: r.campaign || '', priority: r.priority || '', owner: r.owner || r['assigned to'] || '', notes: r.notes || '' }));
      if (!rowsIn.length) { toast.error('The file has no rows under the header'); return; }
      const { data } = await api.post('/marketing/pursuit-list/import', { rows: rowsIn });
      setImportResult({ ...data, file: file.name, total: rowsIn.length });
      load();
    } catch (e) { toast.error(errMsg(e, 'Import failed')); }
    finally { setImporting(false); if (fileRef.current) fileRef.current.value = ''; }
  };

  const editing = editor?.row;
  const formReadOnly = editing ? !canEdit : !canAdd;

  return (
    <MkShell icon={Megaphone} title="Target Accounts" readOnly={readOnly}
      subtitle="Accounts a campaign is going after — hand one to CRM as an enquiry when it engages"
      actions={<>
        <Action icon={RefreshCw} onClick={load} title="Refresh" iconOnly>Refresh</Action>
        <Action icon={Download} onClick={exportCsv} disabled={!shown.length} title="Download this list">Export</Action>
        {canAdd && <>
          <input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={e => importFile(e.target.files?.[0])} />
          <Action icon={Upload} onClick={() => fileRef.current?.click()} disabled={importing}
            title="Add many target accounts from a CSV file (columns: account, campaign, priority, owner, notes)">{importing ? 'Importing…' : 'Import'}</Action>
          <Action icon={Plus} primary onClick={() => open(null)}>Add Target Account</Action>
        </>}
      </>}>

      <StatBand cols={5}>
        {PIPELINE.map(([s, Icon, tone], i) => (
          <Stat key={s} index={i} icon={Icon} tone={tone} label={label(s)} loading={loading}
            value={rows.filter(r => r.status === s).length} onClick={() => setFilterStatus(f => (f === s ? '' : s))} />
        ))}
      </StatBand>

      <Filters>
        <label>Search<input className="mk-search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Account, campaign, enquiry…" /></label>
        <label>Stage
          <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)}>
            <option value="">All stages</option>
            {PIPELINE.map(([s]) => <option key={s} value={s}>{label(s)}</option>)}
          </select>
        </label>
        <label>Campaign
          <select value={filterCamp} onChange={e => setFilterCamp(e.target.value)}>
            <option value="">All campaigns</option>
            {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <label>Priority
          <select value={filterPriority} onChange={e => setFilterPriority(e.target.value)}>
            <option value="">All priorities</option>
            {[...PRIORITIES].reverse().map(p => <option key={p} value={p}>{label(p)}</option>)}
          </select>
        </label>
        <label>Owner
          <select value={filterOwner} onChange={e => setFilterOwner(e.target.value)}>
            <option value="">Everyone</option>
            {employees.map(e => <option key={e.id} value={e.id}>{empName(e)}</option>)}
          </select>
        </label>
        <Spacer />
        {(search || filterStatus || filterCamp || filterPriority || filterOwner) && (
          <button type="button" className="mk-btn mk-btn--ghost"
            onClick={() => { setSearch(''); setFilterStatus(''); setFilterCamp(''); setFilterPriority(''); setFilterOwner(''); }}>Clear filters</button>
        )}
      </Filters>

      <MkTable loading={loading} error={error} rows={shown} onOpen={open}
        empty={rows.length ? 'No target accounts match these filters.' : 'No target accounts yet — add the accounts a campaign is going after, or import a CSV.'}
        emptyActions={!rows.length && canAdd ? <>
          <button type="button" className="pulse-btn-primary" onClick={() => open(null)}>Add Target Account</button>
          <button type="button" className="pulse-btn-secondary" onClick={downloadTemplate}>CSV template</button>
        </> : null}
        cols={[
          { label: 'Account', get: nameOf, strong: true },
          { label: 'Campaign', get: r => r.campaign_name || '—', nowrap: true },
          { label: 'Stage', get: r => (r.lead_id
            ? <span title="Handed to CRM — update the enquiry's status in CRM → Enquiries"><Badge value="converted" tone="ok" text="Converted" /> <Lock size={11} /></span>
            : <Badge value={r.status} tone={STAGE_TONE[r.status]} />) },
          { label: 'Priority', get: r => <Badge value={r.priority} /> },
          { label: 'Owner', get: r => r.assigned_to_name || '—' },
          { label: 'Last contact', nowrap: true, get: r => (Number(r.activity_count) > 0
            ? <>{fmtWhen(r.last_activity_at)}<span className="mk-muted"> · {r.last_activity_type} · {r.activity_count}</span></>
            : <span className="mk-muted">Not contacted yet</span>) },
          { label: 'Enquiry', nowrap: true, get: r => (r.lead_id
            ? <button type="button" className="mk-link" onClick={() => navigate(`/Leads?open=${r.lead_id}`)} title="Open this enquiry in CRM">
                {r.lead_iem_no || 'Enquiry'}{r.lead_status ? <span className="mk-muted"> · {r.lead_status}</span> : null}
              </button>
            : canEdit
              ? <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={() => createEnquiry(r)} title="Create an enquiry in CRM with this campaign"><UserPlus size={12} /> Create enquiry</button>
              : <span className="mk-muted">—</span>) },
          { label: 'Notes', get: r => r.notes || '—', clip: true },
        ]} />

      {editor && (
        <FormDialog title={editing ? (formReadOnly ? nameOf(editing) : `Edit — ${nameOf(editing)}`) : 'Add target account'}
          subtitle={editing?.campaign_name}
          badge={editing ? (editing.lead_id ? <Badge value="converted" tone="ok" text={`Enquiry ${editing.lead_iem_no || ''}`} /> : <Badge value={editing.status} tone={STAGE_TONE[editing.status]} />) : null}
          onClose={() => setEditor(null)} onSave={save} saving={saving} readOnly={formReadOnly}
          saveLabel={editing ? 'Save' : 'Add Target Account'}
          extra={editing && <>
            {canDelete && <button type="button" className="mk-btn mk-btn--danger" onClick={() => setPendingDelete(editing.id)}><Trash2 size={13} /> Delete</button>}
            <button type="button" className="mk-btn mk-btn--ghost" onClick={() => openLog(editing)}><Phone size={13} /> {canEdit ? 'Log a call / meeting' : 'Call log'}</button>
            {canEdit && !editing.lead_id && <button type="button" className="mk-btn mk-btn--ghost" onClick={() => createEnquiry(editing)}><UserPlus size={13} /> Create enquiry</button>}
          </>}>
          <Field label="Account" required full hint="Pick a CRM account, or leave it on “New company” and type the name">
            <select value={form.account_id} onChange={e => set('account_id', e.target.value)}>
              <option value="">— New company (type below) —</option>
              {accounts.map(a => <option key={a.id} value={a.id}>{a.name || a.account_name}</option>)}
            </select>
          </Field>
          <Field label="Company name" full>
            <input value={form.account_name} disabled={!!form.account_id} placeholder="Company name, if not an account yet" onChange={e => set('account_name', e.target.value)} />
          </Field>
          <Field label="Campaign">
            <select value={form.campaign_id} onChange={e => set('campaign_id', e.target.value)}>
              <option value="">— None —</option>
              {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          <Field label="Owner">
            <select value={form.assigned_to} onChange={e => set('assigned_to', e.target.value)}>
              <option value="">— Select —</option>
              {employees.map(e => <option key={e.id} value={e.id}>{empName(e)}</option>)}
            </select>
          </Field>
          <Field label="Priority">
            <select value={form.priority} onChange={e => set('priority', e.target.value)}>
              <option value="">Default (Marketing Settings)</option>
              {withCurrent(PRIORITIES, form.priority).map(p => <option key={p} value={p}>{label(p)}</option>)}
            </select>
          </Field>
          {editing && !editing.lead_id && (
            <Field label="Stage" hint="“Converted” is set by Create enquiry">
              <select value={form.status} onChange={e => set('status', e.target.value)}>
                {PIPELINE.filter(([s]) => s !== 'converted').map(([s]) => <option key={s} value={s}>{label(s)}</option>)}
              </select>
            </Field>
          )}
          {editing?.lead_id && <div className="mk-form-note">Handed to CRM as {editing.lead_iem_no || 'an enquiry'} — its status is updated in CRM → Enquiries.</div>}
          <Field label="Notes" full><textarea rows={3} value={form.notes} onChange={e => set('notes', e.target.value)} /></Field>
        </FormDialog>
      )}

      {actFor && (
        <RecordDialog title={`Call log — ${nameOf(actFor)}`} width={600} fields={[]} onClose={() => setActFor(null)}
          subtitle={actFor.lead_id
            ? `Handed to CRM as ${actFor.lead_iem_no || 'an enquiry'} — this log is its trail too.`
            : 'Saved to the one CRM activity log. The first call / meeting moves a Targeted account to Contacted.'}
          actions={<>
            <button type="button" className="pulse-btn-secondary" onClick={() => setActFor(null)}>Close</button>
            {canEdit && <button type="button" className="pulse-btn-primary" disabled={actSaving} onClick={saveActivity}>{actSaving ? 'Saving…' : 'Log it'}</button>}
          </>}>
          {canEdit && (
            <form className="mk-form" onSubmit={e => { e.preventDefault(); saveActivity(); }} style={{ marginBottom: 18 }}>
              <Field label="Type">
                <select value={actForm.activity_type} onChange={e => setActForm(f => ({ ...f, activity_type: e.target.value }))}>
                  {ACT_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </Field>
              <Field label="When" required>
                <input type="datetime-local" max={nowLocal()} value={actForm.activity_date} onChange={e => setActForm(f => ({ ...f, activity_date: e.target.value }))} />
              </Field>
              <Field label="Duration (min)"><input type="number" min={0} value={actForm.duration_mins} onChange={e => setActForm(f => ({ ...f, duration_mins: e.target.value }))} /></Field>
              <Field label="Next follow-up"><input type="date" value={actForm.next_followup_date} onChange={e => setActForm(f => ({ ...f, next_followup_date: e.target.value }))} /></Field>
              <Field label="What happened?" required full>
                <textarea rows={3} value={actForm.description} onChange={e => setActForm(f => ({ ...f, description: e.target.value }))} />
              </Field>
            </form>
          )}
          <MkTable title={`History · ${acts.length}`} loading={actsLoading} rows={acts} empty="Nothing logged yet."
            cols={[
              { label: 'When', get: a => fmtWhen(a.activity_date), nowrap: true },
              { label: 'Type', get: a => label(a.activity_type) },
              { label: 'What happened', get: a => a.description || a.subject || '—' },
              { label: 'By', get: a => a.performed_by_name || '—' },
              { label: 'Follow-up', get: a => (a.next_followup_date ? String(a.next_followup_date).slice(0, 10) : '—'), nowrap: true },
            ]} />
        </RecordDialog>
      )}

      {importResult && (
        <RecordDialog title={`Import — ${importResult.file}`} width={560} fields={[]} onClose={() => setImportResult(null)}
          actions={<>
            <button type="button" className="pulse-btn-secondary" onClick={downloadTemplate}><FileDown size={13} /> CSV template</button>
            <button type="button" className="pulse-btn-primary" onClick={() => setImportResult(null)}>Close</button>
          </>}>
          <p style={{ margin: '0 0 12px', fontSize: 13 }}>
            <b>{importResult.created}</b> of {importResult.total} row(s) added.
            {(importResult.rows || []).some(r => !r.matched_account) && ' Rows whose company is not a CRM account were added with the typed name.'}
          </p>
          {importResult.skipped?.length > 0 && (
            <MkTable title={`Skipped (${importResult.skipped.length})`} rows={importResult.skipped} rowKey="line"
              cols={[
                { label: 'Line', get: k => k.line, num: true },
                { label: 'Account', get: k => k.account || '—' },
                { label: 'Why', get: k => <span className="mk-warn-text">{k.reason}</span> },
              ]} />
          )}
        </RecordDialog>
      )}

      <ConfirmDialog open={!!pendingDelete} title="Remove target account" message="Remove this account from the target list?"
        confirmLabel="Remove" variant="warning" onConfirm={doDelete} onCancel={() => setPendingDelete(null)} />
    </MkShell>
  );
}
