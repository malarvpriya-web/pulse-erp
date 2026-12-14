/**
 * CRM → Customers → Accounts (rebuilt 8 Dec 26).
 *
 * ONE customer list. A customer is one record in the company's customer master
 * (the Finance party — the one invoices, orders and payments use); the CRM
 * account is that customer's sales profile: industry, type, owner, team, deals.
 * Every Finance customer now has its profile automatically, so this list and
 * Customer 360 show the same customers (Accounts showed 9 of 27 before — the
 * 18 holding the sales orders were missing).
 *
 * Click a row → edit the profile, or open the full Customer 360 (which also
 * holds the account team and parent / child group from the retired Account
 * Detail page). "Find duplicates" lists customers that look the same and
 * merges them — every enquiry, deal, contact, quotation, order and invoice
 * moves to the one kept.
 */
import { useCallback, useEffect, useState } from 'react';
import { Building2, Plus, Download, RefreshCw, Copy } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import VocabSelect from '@/components/core/VocabSelect';
import useOpenRecord from '@/hooks/useOpenRecord';
import { useAuth } from '@/context/AuthContext';
import {
  CrmShell, Action, Filters, Spacer, Badge, MkTable, FormDialog, Field, useCrmAccess,
  fmtL, fmtD, downloadCsv, errText,
} from '../crmShared';

const TYPES = ['Customer', 'Prospect', 'Partner', 'Competitor'];
const TYPE_TONE = { customer: 'info', prospect: 'purple', partner: 'ok', competitor: 'bad' };
const arr = d => (Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : Array.isArray(d?.employees) ? d.employees : []);
const blank = () => ({ name: '', account_type: 'Customer', industry: '', phone: '', email: '', website: '', annual_revenue: '', employee_count: '', status: 'Active', assigned_to: '', gstin: '' });

export default function Accounts({ embedded, setPage }) {
  const toast = useToast();
  const { role } = useAuth();
  const { readOnly, canAdd, canEdit, canDelete } = useCrmAccess();
  const canMerge = !readOnly && ['super_admin', 'admin', 'manager'].includes(role);
  const [f, setF] = useState({ search: '', type: '', industry: '', owner: '', city: '' });
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [people, setPeople] = useState([]);
  const [dialog, setDialog] = useState(null);
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [dups, setDups] = useState(null);       // null | { loading, pairs }
  const [merge, setMerge] = useState(null);     // { keep, drop }

  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const r = await api.get('/crm/accounts', { params: Object.fromEntries(Object.entries(f).filter(([, v]) => v)) });
      setRows(r.data?.accounts || []);
    } catch (e) { setError(errText(e, 'Could not load customers')); }
    finally { setLoading(false); }
  }, [f]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  useEffect(() => { api.get('/employees', { params: { status: 'active', limit: 500 } }).then(r => setPeople(arr(r.data))).catch(() => {}); }, []);

  const openRow = useCallback(a => setDialog({ row: a, form: {
    name: a.name || '', account_type: a.account_type || 'Customer', industry: a.industry || '', phone: a.phone || '', email: a.email || '',
    website: a.website || '', annual_revenue: a.annual_revenue || '', employee_count: a.employee_count || '', status: a.status || 'Active',
    assigned_to: a.assigned_to || '', gstin: a.gstin || '',
  } }), []);
  useOpenRecord(rows, openRow);

  const open360 = a => {
    if (!a.party_id) return;
    if (setPage) setPage('CRMCustomers', { tab: 'c360', party_id: a.party_id });
    else window.location.assign(`/CRMCustomers?tab=c360&party_id=${a.party_id}`);
  };
  const save = async () => {
    const fm = dialog.form;
    if (!fm.name.trim()) { toast.error('Customer name is required'); return; }
    setSaving(true);
    try {
      if (dialog.row) await api.put(`/crm/accounts/${dialog.row.id}`, fm);
      else await api.post('/crm/accounts', fm);
      toast.success(dialog.row ? 'Customer saved' : 'Customer added — it is in Finance’s customer list too');
      setDialog(null); load();
    } catch (e) {
      const id = e?.response?.data?.account_id;
      toast.error(errText(e, 'Could not save'));
      if (id) { const hit = rows.find(r => r.id === id); if (hit) openRow(hit); }
    } finally { setSaving(false); }
  };
  const remove = async () => {
    const id = pendingDelete; setPendingDelete(null);
    try { await api.delete(`/crm/accounts/${id}`); toast.success('Removed'); setDialog(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not remove')); }
  };
  const findDups = async () => {
    setDups({ loading: true, pairs: [] });
    try { const r = await api.get('/crm/accounts/duplicates'); setDups({ loading: false, pairs: r.data?.pairs || [] }); }
    catch (e) { setDups(null); toast.error(errText(e, 'Could not check duplicates')); }
  };
  const doMerge = async () => {
    const { keep, drop } = merge; setMerge(null);
    try {
      const r = await api.post('/crm/accounts/merge', { survivor_id: keep.id, duplicate_id: drop.id });
      toast.success(r.data?.message || 'Merged'); findDups(); load();
    } catch (e) { toast.error(errText(e, 'Could not merge')); }
  };

  const personName = p => p.name || [p.first_name, p.last_name].filter(Boolean).join(' ') || `#${p.id}`;
  const cols = [
    { label: 'Customer', strong: true, get: a => a.name },
    { label: 'Code', nowrap: true, get: a => a.party_code || '—' },
    { label: 'Type', get: a => <Badge value={a.account_type} text={a.account_type || '—'} tone={TYPE_TONE[(a.account_type || '').toLowerCase()]} /> },
    { label: 'Industry', get: a => a.industry || '—' },
    { label: 'City', get: a => a.city || '—' },
    { label: 'Owner', get: a => a.owner_name || '—' },
    { label: 'Enquiries', num: true, get: a => a.enquiries_count || 0 },
    { label: 'Deals', num: true, get: a => a.opportunities_count || 0 },
    { label: 'Open pipeline', num: true, get: a => (Number(a.open_pipeline_value) ? fmtL(a.open_pipeline_value) : '—') },
    { label: 'Orders', num: true, get: a => a.orders_count || 0 },
  ];
  const exportCsv = () => downloadCsv('customers.csv', [
    { key: 'name', label: 'Customer' }, { key: 'party_code', label: 'Code' }, { key: 'account_type', label: 'Type' },
    { key: 'industry', label: 'Industry' }, { key: 'city', label: 'City' }, { key: 'gstin', label: 'GSTIN' }, { key: 'phone', label: 'Phone' },
    { key: 'email', label: 'E-mail' }, { key: 'owner_name', label: 'Owner' }, { key: 'enquiries_count', label: 'Enquiries' },
    { key: 'opportunities_count', label: 'Deals' }, { key: 'open_pipeline_value', label: 'Open pipeline' }, { key: 'orders_count', label: 'Orders' },
  ], rows);

  const fm = dialog?.form;
  const setFm = (k, v) => setDialog(d => ({ ...d, form: { ...d.form, [k]: v } }));
  const editable = dialog && (dialog.row ? canEdit : canAdd);
  const cities = [...new Set(rows.map(r => r.city).filter(Boolean))].sort();

  return (
    <CrmShell embedded={embedded} icon={Building2} title="Accounts" readOnly={readOnly}
      subtitle="Every customer in the company's customer master, with its sales profile"
      actions={<>
        <Action icon={RefreshCw} onClick={load}>Refresh</Action>
        <Action icon={Download} onClick={exportCsv} disabled={!rows.length}>CSV</Action>
        <Action icon={Copy} onClick={findDups}>Find duplicates</Action>
        {canAdd && <Action icon={Plus} primary onClick={() => setDialog({ form: blank() })}>Add customer</Action>}
      </>}>
      <Filters>
        <label>Search<input className="mk-search" value={f.search} onChange={e => set('search', e.target.value)} placeholder="Name, code, GSTIN, city, industry…" /></label>
        <label>Type<select value={f.type} onChange={e => set('type', e.target.value)}><option value="">All</option>{TYPES.map(t => <option key={t} value={t.toLowerCase()}>{t}</option>)}</select></label>
        <label>Industry<VocabSelect vocab="industries" value={f.industry} placeholder="All" onChange={v => set('industry', v || '')} /></label>
        <label>Owner<select value={f.owner} onChange={e => set('owner', e.target.value)}><option value="">Anyone</option>{people.map(p => <option key={p.id} value={p.id}>{personName(p)}</option>)}</select></label>
        <label>City<select value={f.city} onChange={e => set('city', e.target.value)}><option value="">All</option>{cities.map(c => <option key={c} value={c}>{c}</option>)}</select></label>
        <Spacer />
        <span className="mk-muted">{rows.length} customer{rows.length === 1 ? '' : 's'}</span>
      </Filters>
      <MkTable cols={cols} rows={rows} loading={loading} error={error} onOpen={openRow} empty="No customers match these filters." />

      {dialog && (
        <FormDialog width={720} title={dialog.row ? dialog.row.name : 'Add customer'}
          subtitle={dialog.row ? [dialog.row.party_code, dialog.row.gstin && `GSTIN ${dialog.row.gstin}`, `since ${fmtD(dialog.row.created_at)}`].filter(Boolean).join(' · ') : 'Added once — Finance, Sales and CRM all use the same customer'}
          onClose={() => setDialog(null)} onSave={save} saving={saving} readOnly={!editable}
          extra={dialog.row && <>
            {canDelete && <button type="button" className="mk-btn mk-btn--danger" onClick={() => setPendingDelete(dialog.row.id)}>Remove</button>}
            <button type="button" className="pulse-btn-secondary" onClick={() => open360(dialog.row)}>Open Customer 360</button>
          </>}>
          <Field label="Customer name" required full hint={dialog.row ? 'Renaming here renames the customer everywhere (Finance too)' : undefined}>
            <input value={fm.name} onChange={e => setFm('name', e.target.value)} />
          </Field>
          <Field label="Type"><VocabSelect vocab="account-types" value={fm.account_type} onChange={v => setFm('account_type', v)} /></Field>
          <Field label="Industry"><VocabSelect vocab="industries" value={fm.industry} placeholder="Select…" onChange={v => setFm('industry', v)} /></Field>
          <Field label="Account owner"><select value={fm.assigned_to} onChange={e => setFm('assigned_to', e.target.value)}><option value="">—</option>{people.map(p => <option key={p.id} value={p.id}>{personName(p)}</option>)}</select></Field>
          <Field label="Status"><select value={fm.status} onChange={e => setFm('status', e.target.value)}>{['Active', 'Inactive', 'Prospect'].map(s => <option key={s}>{s}</option>)}</select></Field>
          <Field label="Phone"><input value={fm.phone} onChange={e => setFm('phone', e.target.value)} /></Field>
          <Field label="E-mail"><input type="email" value={fm.email} onChange={e => setFm('email', e.target.value)} /></Field>
          <Field label="Website"><input value={fm.website} onChange={e => setFm('website', e.target.value)} /></Field>
          {!dialog.row && <Field label="GSTIN" hint="Matches an existing Finance customer with the same GSTIN"><input value={fm.gstin} onChange={e => setFm('gstin', e.target.value.toUpperCase())} /></Field>}
          <Field label="Annual revenue (₹)"><input type="number" min="0" value={fm.annual_revenue} onChange={e => setFm('annual_revenue', e.target.value)} /></Field>
          <Field label="Employees"><input type="number" min="0" value={fm.employee_count} onChange={e => setFm('employee_count', e.target.value)} /></Field>
          {dialog.row && <div className="mk-form-note">City, address, GSTIN, credit and bank details are kept in Finance → Customers &amp; Suppliers.</div>}
        </FormDialog>
      )}

      {dups && (
        <FormDialog width={860} readOnly title="Customers that look the same"
          subtitle="Merging keeps one customer and moves every enquiry, deal, contact, activity, quotation, order and invoice to it. The other is retired, not deleted."
          onClose={() => setDups(null)}>
          <div className="mk-field--full">
            <MkTable loading={dups.loading} rows={dups.pairs} rowKey="a_id" empty="No likely duplicates found."
              cols={[
                { label: 'Customer A', get: p => <><strong>{p.a_name}</strong><div className="mk-muted">{p.a_code} · {p.a_orders} orders · {p.a_deals} deals</div></> },
                { label: 'Customer B', get: p => <><strong>{p.b_name}</strong><div className="mk-muted">{p.b_code} · {p.b_orders} orders · {p.b_deals} deals</div></> },
                { label: 'Why', get: p => p.reason },
                ...(canMerge ? [{ label: '', get: p => <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={() => setMerge({ keep: { id: p.a_id, name: p.a_name }, drop: { id: p.b_id, name: p.b_name } })}>Keep A</button>
                  <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={() => setMerge({ keep: { id: p.b_id, name: p.b_name }, drop: { id: p.a_id, name: p.a_name } })}>Keep B</button>
                </div> }] : []),
              ]} />
            {!canMerge && <p className="mk-muted">Only managers and admins can merge customers.</p>}
          </div>
        </FormDialog>
      )}

      <ConfirmDialog open={!!merge} title={merge ? `Merge “${merge.drop.name}” into “${merge.keep.name}”?` : ''}
        message="Everything on the second customer moves to the first. This cannot be undone from the screen." confirmLabel="Merge"
        variant="danger" onConfirm={doMerge} onCancel={() => setMerge(null)} />
      <ConfirmDialog open={pendingDelete !== null} title="Remove this customer from CRM?"
        message="Only a customer with no contacts, deals or orders can be removed." confirmLabel="Remove"
        variant="danger" onConfirm={remove} onCancel={() => setPendingDelete(null)} />
    </CrmShell>
  );
}
