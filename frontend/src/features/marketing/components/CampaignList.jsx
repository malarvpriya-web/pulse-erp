/**
 * CampaignList — the "Campaigns" tab of Marketing → Campaigns.
 *
 * Plan campaigns, record spend, open each one's Results (the campaign detail
 * tab). One row per campaign with what it cost and produced; click a row to
 * open it (edit, Results, pause / resume, delete in the dialog).
 *  - The figures are status counts only (8 Dec 26): money and enquiry totals
 *    are on Dashboard → Overview and were repeated here.
 *  - Spend = supplier bills tagged to the campaign in Finance (approved, ex-GST)
 *    + "other spend" typed here for costs that never pass through a bill.
 *  - A campaign past its end date is completed by the daily job; reopening it
 *    needs a later end date (the server refuses otherwise).
 *  - Types: one list shared with the server, plus older values still on rows.
 */
import { useState, useEffect, useCallback } from 'react';
import { RefreshCw, Plus, Trash2, Megaphone, Download, BarChart3, Pause, Play, Layers, Activity, FileEdit, CheckCircle, PauseCircle } from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import api from '@/services/api/client';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { useToast } from '@/context/ToastContext';
import useOpenRecord from '@/hooks/useOpenRecord';
import { StatBand, Stat } from '@/components/pulse-ui';
import {
  CAMPAIGN_TYPES, CAMPAIGN_STATUSES, label, withCurrent, withSeen, useMarketingAccess,
  downloadCsv, MkShell, Action, Filters, Spacer, MkTable, Badge, FormDialog, Field, fmtL, fmtD, d10, today,
} from '../marketingShared';

// Leads are NOT typed: they are counted from enquiries tagged with the campaign.
// Type '' and owner '' let Marketing Settings supply the defaults.
const BLANK = {
  name: '', type: '', status: 'draft', budget: '', spent: '', target_leads: '',
  start_date: '', end_date: '', description: '', owner_id: '', target_audience: '',
};
const empName = (e) => e.name || `${e.first_name || ''} ${e.last_name || ''}`.trim();
const STATUS_TONE = { draft: 'muted', active: 'ok', paused: 'warn', completed: 'info', cancelled: 'bad' };

export default function CampaignList({ embedded = false }) {
  const navigate = useNavigate();
  const toast = useToast();
  const { readOnly, canAdd, canEdit, canDelete } = useMarketingAccess();
  const errMsg = (e, d) => e?.response?.data?.error || d;
  const [rows, setRows] = useState([]);
  const [stats, setStats] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editor, setEditor] = useState(null);
  const [form, setForm] = useState(BLANK);
  const [saving, setSaving] = useState(false);
  const [filterType, setFilterType] = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  const [search, setSearch] = useState('');
  const [filterOwner, setFilterOwner] = useState('');
  const [pendingDelete, setPendingDelete] = useState(null);
  const [employees, setEmployees] = useState([]);
  const [knownTypes, setKnownTypes] = useState(CAMPAIGN_TYPES);

  useEffect(() => {
    api.get('/employees').then(r => { const d = r.data; setEmployees(Array.isArray(d) ? d : (d?.employees || d?.data || [])); }).catch(() => setEmployees([]));
    // Every type in use (standard list + older values), so the filter covers all rows.
    api.get('/marketing/dashboard/filter-options').then(r => setKnownTypes(withSeen(CAMPAIGN_TYPES, r.data?.types || []))).catch(() => {});
  }, []);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const params = {};
      if (filterType) params.type = filterType;
      if (filterStatus) params.status = filterStatus;
      if (search) params.search = search;
      if (filterOwner) params.owner_id = filterOwner;
      const [campsRes, statsRes] = await Promise.allSettled([
        api.get('/marketing/campaigns', { params }),
        api.get('/marketing/campaigns/stats'),
      ]);
      if (campsRes.status !== 'fulfilled') setError(errMsg(campsRes.reason, 'Campaigns could not be loaded.'));
      setRows(campsRes.status === 'fulfilled' && Array.isArray(campsRes.value?.data) ? campsRes.value.data : []);
      setStats(statsRes.status === 'fulfilled' ? (statsRes.value?.data || {}) : {});
    } finally { setLoading(false); }
  }, [filterType, filterStatus, search, filterOwner]);
  useEffect(() => { load(); }, [load]);

  const open = useCallback((r) => {
    setForm(r ? {
      name: r.name || '', type: r.type || '', status: r.status || 'draft',
      budget: r.budget ?? '', spent: r.other_spent ?? r.spent ?? '', target_leads: r.target_leads ?? '',
      owner_id: r.owner_id || '', target_audience: r.target_audience || '',
      start_date: d10(r.start_date), end_date: d10(r.end_date), description: r.description || '',
    } : BLANK);
    setEditor(r ? { id: r.id, row: r } : {});
  }, []);
  // ?open=<id> opens that campaign (Results tab, notifications, other pages);
  // ?new=1 opens a blank one (Dashboard → New Campaign).
  useOpenRecord(rows, open);
  const [sp] = useSearchParams();
  const wantsNew = sp.get('new') === '1' && canAdd;
  useEffect(() => { if (wantsNew) open(null); }, [wantsNew, open]);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const editing = editor?.row;
  const editId = editing?.id || null;

  const save = async () => {
    if (!String(form.name).trim()) return toast.error('Give the campaign a name');
    if (!form.start_date) return toast.error('Pick a start date');
    if (form.end_date && form.start_date && form.end_date < form.start_date) return toast.error('End date cannot be before the start date');
    if (form.end_date && form.end_date < today() && ['draft', 'active', 'paused'].includes(form.status)) {
      return toast.error('The end date has passed — set the status to Completed or Cancelled, or move the end date forward');
    }
    setSaving(true);
    const body = { ...form };
    ['budget', 'spent', 'target_leads'].forEach(k => { body[k] = body[k] === '' ? 0 : body[k]; });
    ['type', 'owner_id', 'end_date'].forEach(k => { if (body[k] === '') body[k] = editId && k === 'end_date' ? null : undefined; });
    try {
      if (editId) await api.put(`/marketing/campaigns/${editId}`, body);
      else await api.post('/marketing/campaigns', body);
      toast.success(editId ? 'Campaign updated' : 'Campaign created');
      setEditor(null); load();
    } catch (e) { toast.error(errMsg(e, 'Save failed')); }
    finally { setSaving(false); }
  };
  const toggle = async (r) => {
    const next = r.status === 'active' ? 'paused' : 'active';
    try { await api.patch(`/marketing/campaigns/${r.id}/status`, { status: next }); toast.success(next === 'active' ? 'Campaign resumed' : 'Campaign paused'); setEditor(null); load(); }
    catch (e) { toast.error(errMsg(e, 'Update failed')); }
  };
  const doDelete = async () => {
    const id = pendingDelete; setPendingDelete(null);
    try { await api.delete(`/marketing/campaigns/${id}`); setEditor(null); load(); }
    catch (e) { toast.error(errMsg(e, 'Delete failed')); }
  };
  const results = (id) => { setEditor(null); navigate(`/Campaigns?tab=results&campaign=${id}`); };

  const exportCsv = () => downloadCsv(`campaigns-${today()}.csv`, [
    { key: 'campaign_code', label: 'Code' }, { key: 'name', label: 'Campaign' },
    { label: 'Type', get: r => label(r.type) }, { label: 'Status', get: r => label(r.status) },
    { key: 'owner_name', label: 'Owner' }, { label: 'Start', get: r => d10(r.start_date) }, { label: 'End', get: r => d10(r.end_date) },
    { key: 'budget', label: 'Budget' }, { key: 'billed_spent', label: 'Billed spend (Finance)' }, { key: 'other_spent', label: 'Other spend' },
    { key: 'total_spent', label: 'Total spend' }, { key: 'target_leads', label: 'Target enquiries' }, { key: 'actual_leads', label: 'Enquiries' },
    { key: 'opportunities', label: 'Deals' }, { key: 'orders_booked', label: 'Orders' }, { key: 'revenue', label: 'Revenue' },
    { key: 'roi', label: 'ROI %' }, { key: 'target_audience', label: 'Audience' },
  ], rows);

  const formReadOnly = editId ? !canEdit : !canAdd;
  const statusStat = (s, Icon, tone, i) => (
    <Stat index={i} icon={Icon} tone={tone} label={label(s)} value={stats[s] ?? 0} loading={loading}
      onClick={() => setFilterStatus(f => (f === s ? '' : s))} />
  );

  return (
    <MkShell embedded={embedded} icon={Megaphone} title="Campaigns" readOnly={readOnly}
      subtitle="Plan campaigns, record spend, and open each one's Results — totals are on the Dashboard"
      actions={<>
        <Action icon={RefreshCw} onClick={load} title="Refresh" iconOnly>Refresh</Action>
        <Action icon={Download} onClick={exportCsv} disabled={!rows.length} title="Download this list">Export</Action>
        {canAdd && <Action icon={Plus} primary onClick={() => open(null)}>New Campaign</Action>}
      </>}>

      <StatBand cols={5}>
        <Stat index={0} icon={Layers} label="All campaigns" value={stats.total ?? 0} loading={loading} onClick={() => setFilterStatus('')}
          sub={stats.past_end > 0 ? `${stats.past_end} past end date — completed by the daily job` : undefined} />
        {statusStat('active', Activity, 'success', 1)}
        {statusStat('paused', PauseCircle, 'warning', 2)}
        {statusStat('draft', FileEdit, 'neutral', 3)}
        {statusStat('completed', CheckCircle, 'info', 4)}
      </StatBand>

      <Filters>
        <label>Search<input className="mk-search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Campaign name or code…" /></label>
        <label>Type
          <select value={filterType} onChange={e => setFilterType(e.target.value)}>
            <option value="">All types</option>
            {knownTypes.map(t => <option key={t} value={t}>{label(t)}</option>)}
          </select>
        </label>
        <label>Status
          <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)}>
            <option value="">All statuses</option>
            {CAMPAIGN_STATUSES.map(s => <option key={s} value={s}>{label(s)}</option>)}
          </select>
        </label>
        <label>Owner
          <select value={filterOwner} onChange={e => setFilterOwner(e.target.value)}>
            <option value="">Everyone</option>
            {employees.map(e => <option key={e.id} value={e.id}>{empName(e)}</option>)}
          </select>
        </label>
        <Spacer />
        {(search || filterType || filterStatus || filterOwner) && (
          <button type="button" className="mk-btn mk-btn--ghost" onClick={() => { setSearch(''); setFilterType(''); setFilterStatus(''); setFilterOwner(''); }}>Clear filters</button>
        )}
      </Filters>

      <MkTable loading={loading} error={error} rows={rows} onOpen={open}
        empty={search || filterType || filterStatus || filterOwner ? 'No campaign matches these filters.' : 'No campaigns yet.'}
        emptyActions={canAdd && !(search || filterType || filterStatus || filterOwner)
          ? <button type="button" className="pulse-btn-primary" onClick={() => open(null)}>Create Campaign</button> : null}
        cols={[
          { label: 'Campaign', strong: true, get: r => <>{r.name}{r.campaign_code ? <div className="mk-muted">{r.campaign_code}</div> : null}</> },
          { label: 'Type', get: r => label(r.type) || '—' },
          { label: 'Status', nowrap: true, get: r => <><Badge value={r.status} tone={STATUS_TONE[r.status]} />{r.is_past_end ? <> <Badge value="ended" tone="warn" text="Ended" /></> : null}</> },
          { label: 'Owner', get: r => r.owner_name || '—' },
          { label: 'Dates', nowrap: true, get: r => `${fmtD(r.start_date)} → ${r.end_date ? fmtD(r.end_date) : 'Ongoing'}` },
          { label: 'Budget', num: true, get: r => fmtL(r.budget) },
          { label: 'Spent', num: true, get: r => {
            const spent = Number(r.total_spent ?? r.spent) || 0;
            const pct = Number(r.budget) > 0 ? Math.round((spent / Number(r.budget)) * 100) : null;
            return <span title={`Billed in Finance ${fmtL(r.billed_spent)} (${r.bill_count || 0} bill(s)) + other ${fmtL(r.other_spent)}`}
              className={r.budget_alert ? 'mk-warn-text' : undefined}>{fmtL(spent)}{pct != null ? <div className="mk-muted">{pct}% of budget</div> : null}</span>;
          } },
          { label: 'Enquiries', num: true, get: r => `${r.actual_leads || 0} / ${r.target_leads || 0}` },
          { label: 'Orders', num: true, get: r => r.orders_booked ?? 0 },
          { label: 'Revenue', num: true, get: r => fmtL(r.revenue) },
          { label: 'ROI', num: true, get: r => (r.roi == null ? '—' : `${r.roi}%`) },
          { label: '', get: r => <button type="button" className="mk-link" onClick={() => results(r.id)}
              title="Everything about this campaign: what it produced, its accounts, tasks, deliverables, hours and bills">Results</button> },
        ]} />

      {editor && (
        <FormDialog title={editId ? (formReadOnly ? form.name : 'Edit campaign') : 'New campaign'} subtitle={editing?.campaign_code}
          badge={editing ? <Badge value={editing.status} tone={STATUS_TONE[editing.status]} /> : null}
          onClose={() => setEditor(null)} onSave={save} saving={saving} readOnly={formReadOnly}
          saveLabel={editId ? 'Save' : 'Create Campaign'}
          extra={editing && <>
            {canDelete && <button type="button" className="mk-btn mk-btn--danger" onClick={() => setPendingDelete(editing.id)}><Trash2 size={13} /> Delete</button>}
            {canEdit && !editing.is_past_end && ['active', 'paused'].includes(editing.status) && (
              <button type="button" className="mk-btn mk-btn--ghost" onClick={() => toggle(editing)}>
                {editing.status === 'active' ? <><Pause size={13} /> Pause</> : <><Play size={13} /> Resume</>}
              </button>
            )}
            <button type="button" className="mk-btn mk-btn--ghost" onClick={() => results(editing.id)}><BarChart3 size={13} /> Results</button>
          </>}>
          <Field label="Campaign name" required full><input value={form.name} onChange={e => set('name', e.target.value)} autoFocus /></Field>
          <Field label="Type">
            <select value={form.type} onChange={e => set('type', e.target.value)}>
              {!editId && <option value="">Default (Marketing Settings)</option>}
              {withCurrent(CAMPAIGN_TYPES, editing?.type).map(t => <option key={t} value={t}>{label(t)}{CAMPAIGN_TYPES.includes(t) ? '' : ' (old value)'}</option>)}
            </select>
          </Field>
          <Field label="Status">
            <select value={form.status} onChange={e => set('status', e.target.value)}>
              {CAMPAIGN_STATUSES.map(s => <option key={s} value={s}>{label(s)}</option>)}
            </select>
          </Field>
          <Field label="Start date" required><input type="date" value={form.start_date} onChange={e => set('start_date', e.target.value)} /></Field>
          <Field label="End date"><input type="date" value={form.end_date} min={form.start_date || undefined} onChange={e => set('end_date', e.target.value)} /></Field>
          <Field label="Budget (₹)"><input type="number" min={0} value={form.budget} onChange={e => set('budget', e.target.value)} /></Field>
          <Field label="Other spend (₹)" hint="Costs not paid through a supplier bill in Finance">
            <input type="number" min={0} value={form.spent} onChange={e => set('spent', e.target.value)} />
          </Field>
          <div className="mk-form-note">
            Spend = supplier bills tagged to this campaign in Finance (approved, before GST)
            {editId ? ` — ${fmtL(editing?.billed_spent)} from ${editing?.bill_count || 0} bill(s)` : ''} + other spend typed here.
          </div>
          <Field label="Target enquiries"><input type="number" min={0} value={form.target_leads} onChange={e => set('target_leads', e.target.value)} /></Field>
          <Field label="Owner">
            <select value={form.owner_id} onChange={e => set('owner_id', e.target.value)}>
              <option value="">{editId ? '— None —' : 'Default (Marketing Settings)'}</option>
              {employees.map(e => <option key={e.id} value={e.id}>{empName(e)}</option>)}
            </select>
          </Field>
          <Field label="Target audience" full>
            <input value={form.target_audience} onChange={e => set('target_audience', e.target.value)} placeholder="e.g. EPC contractors in South India" />
          </Field>
          <Field label="Description" full><textarea rows={3} value={form.description} onChange={e => set('description', e.target.value)} /></Field>
        </FormDialog>
      )}

      <ConfirmDialog open={!!pendingDelete} title="Delete Campaign"
        message="Delete this campaign? Enquiries, deals, quotations, orders and bills tagged to it keep their records and lose the campaign tag."
        confirmLabel="Delete" variant="danger" onConfirm={doDelete} onCancel={() => setPendingDelete(null)} />
    </MkShell>
  );
}
