import { useState, useEffect, useCallback } from 'react';
import { ShieldCheck, Plus, RefreshCw } from 'lucide-react';
import api from '@/services/api/client';
import { usePageAccess } from '@/hooks/usePageAccess';
import { PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import { useToast } from '@/context/ToastContext';
import ListFilters, { useListFilters } from '../components/ListFilters';

/**
 * Vendor Center → Approved Vendors (the approved vendor list / source list).
 *
 * Built 30 Nov 26: the AVL API existed with no screen, and Procurement Settings
 * → "Enforce Approved Vendor List" now reads it when an order is raised,
 * converted, edited or approved (avlGate.service.js). One row = one vendor
 * qualified to supply one item, inside its valid dates.
 */
const fmtD = d => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—';
const today = () => new Date().toISOString().slice(0, 10);
const blank = () => ({ id: null, item_id: '', vendor_id: '', approved_by_name: '', valid_from: today(), valid_to: '', lead_time_days: '', min_order_qty: '', notes: '', is_preferred: false });
const statusOf = r => r.status === 'blocked' ? 'blocked'
  : (r.valid_to && String(r.valid_to).slice(0, 10) < today()) ? 'expired' : 'approved';
const CHIP = {
  approved: { label: 'Approved', bg: '#dcfce7', color: '#15803d' },
  expired:  { label: 'Expired',  bg: '#fef3c7', color: '#92400e' },
  blocked:  { label: 'Blocked',  bg: '#fee2e2', color: '#b91c1c' },
};

export default function ApprovedVendorList({ embedded = false }) {
  const { readOnly } = usePageAccess();
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [items, setItems] = useState([]);
  const [vendors, setVendors] = useState([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(null);
  const [editor, setEditor] = useState(false);
  const [form, setForm] = useState(blank());
  const [enforced, setEnforced] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/procurement/avl'); setRows(Array.isArray(r.data) ? r.data : []); }
    catch { setRows([]); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => {
    load();
    api.get('/inventory/items').then(r => setItems(Array.isArray(r.data) ? r.data : (r.data?.items || []))).catch(() => {});
    api.get('/procurement/vendors').then(r => setVendors(Array.isArray(r.data) ? r.data : (r.data?.vendors || []))).catch(() => {});
    api.get('/procurement/settings').then(r => setEnforced(!!r.data?.data?.enforce_avl)).catch(() => {});
  }, [load]);

  const edit = (r) => {
    setForm(r ? {
      id: r.id, is_preferred: !!r.is_preferred,
      item_id: String(r.item_id), vendor_id: String(r.vendor_id), approved_by_name: r.approved_by_name || '',
      valid_from: String(r.valid_from || '').slice(0, 10), valid_to: String(r.valid_to || '').slice(0, 10),
      lead_time_days: r.lead_time_days ?? '', min_order_qty: r.min_order_qty ?? '', notes: r.notes || '',
    } : blank());
    setOpen(null); setEditor(true);
  };

  const save = async () => {
    if (!form.item_id || !form.vendor_id) return toast.error('Choose the item and the vendor');
    try {
      const body = Object.fromEntries(Object.entries(form).filter(([k]) => k !== 'id').map(([k, v]) => [k, v === '' ? null : v]));
      // 10 Dec 26: Edit used to POST a NEW entry; it now updates the one opened.
      if (form.id) await api.put(`/procurement/avl/${form.id}`, body);
      else await api.post('/procurement/avl', body);
      toast.success(form.id ? 'Approved vendor updated' : 'Approved vendor saved'); setEditor(false); load();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not save'); }
  };

  const block = async (r) => {
    const reason = window.prompt(`Why is ${r.vendor_name} being blocked for ${r.item_name}?`);
    if (reason === null) return;
    try { await api.patch(`/procurement/avl/${r.id}/block`, { reason }); toast.success('Blocked'); setOpen(null); load(); }
    catch (e) { toast.error(e.response?.data?.error || 'Could not block'); }
  };
  const reapprove = async (r) => {
    try { await api.patch(`/procurement/avl/${r.id}/approve`, {}); toast.success('Approved again'); setOpen(null); load(); }
    catch (e) { toast.error(e.response?.data?.error || 'Could not approve'); }
  };
  const remove = async (r) => {
    if (!window.confirm(`Remove ${r.vendor_name} from the approved list for ${r.item_name}?`)) return;
    try { await api.delete(`/procurement/avl/${r.id}`); toast.success('Removed'); setOpen(null); load(); }
    catch (e) { toast.error(e.response?.data?.error || 'Could not remove'); }
  };

  const f = useListFilters(rows, {
    search: r => [r.item_code, r.item_name, r.vendor_name, r.approved_by_name],
    selects: [
      { key: 'status', label: 'Status', plural: 'statuses', get: statusOf, labelOf: v => CHIP[v]?.label || v },
      { key: 'vendor', label: 'Vendor', get: r => r.vendor_name },
      { key: 'preferred', label: 'Preferred', get: r => (r.is_preferred ? 'yes' : 'no'), options: [{ value: 'yes', label: 'Preferred only' }, { value: 'no', label: 'Not preferred' }], plural: 'vendors' },
    ],
    date: r => r.valid_from,
  });
  const shown = f.rows;
  const TH = { textAlign: 'left', padding: '10px 12px', fontSize: 12, color: '#6b7280', fontWeight: 600, borderBottom: '1px solid #f0f0f4' };
  const TD = { padding: '10px 12px', fontSize: 13, borderBottom: '1px solid #f9f9fb' };
  const inp = { width: '100%', padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' };
  const lbl = { display: 'block', fontSize: 12, color: '#6b7280', marginTop: 10 };

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={ShieldCheck} eyebrow="Procurement" title="Approved Vendors" subtitle="Which vendors are qualified to supply which items" />
    )}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
        <span style={{ fontSize: 12, color: enforced ? '#15803d' : '#6b7280' }}>
          {enforced == null ? '' : enforced
            ? 'Enforced: purchase orders can only buy listed items from an approved vendor.'
            : 'Not enforced — turn it on in Procurement Settings → Approval Thresholds.'}
        </span>
        <div style={{ flex: 1 }} />
        <button className="pulse-btn-secondary" onClick={load}><RefreshCw size={13} /></button>
        {!readOnly && <button className="pulse-btn-primary" onClick={() => edit(null)}><Plus size={13} /> Approve a Vendor</button>}
      </div>
      <ListFilters f={f} placeholder="Search item, vendor, approver…" />
      <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Item', 'Vendor', 'Valid', 'Lead time', 'Min order', 'Approved by', 'Status'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
          <tbody>
            {loading && <tr><td colSpan={7} style={{ ...TD, color: '#9ca3af' }}>Loading…</td></tr>}
            {!loading && !shown.length && <tr><td colSpan={7} style={{ ...TD, color: '#9ca3af', textAlign: 'center', padding: 32 }}>{rows.length ? 'No entry matches the filters.' : 'No approved vendors recorded.'}</td></tr>}
            {shown.map(r => {
              const st = CHIP[statusOf(r)];
              return (
                <tr key={r.id} {...rowOpen(() => setOpen(r))}>
                  <td style={TD}>{[r.item_code, r.item_name].filter(Boolean).join(' — ')}</td>
                  <td style={TD}>{r.vendor_name}{r.is_preferred ? <span title="Preferred vendor for this item" style={{ marginLeft: 6, fontSize: 11, color: '#15803d', fontWeight: 700 }}>★ Preferred</span> : null}</td>
                  <td style={TD}>{fmtD(r.valid_from)} → {r.valid_to ? fmtD(r.valid_to) : 'open'}</td>
                  <td style={TD}>{r.lead_time_days != null ? `${r.lead_time_days} d` : '—'}</td>
                  <td style={TD}>{r.min_order_qty != null ? Number(r.min_order_qty) : '—'}</td>
                  <td style={TD}>{r.approved_by_name || '—'}</td>
                  <td style={TD}><span style={{ padding: '2px 10px', borderRadius: 12, fontSize: 12, fontWeight: 600, background: st.bg, color: st.color }}>{st.label}</span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {open && (
        <RecordDialog title={`${open.vendor_name} — ${open.item_name}`} badge={CHIP[statusOf(open)].label} onClose={() => setOpen(null)}
          fields={[['Item', [open.item_code, open.item_name].filter(Boolean).join(' — ')], ['Vendor', open.vendor_name], ['Approved on', fmtD(open.approved_date)], ['Approved by', open.approved_by_name || '—'], ['Valid', `${fmtD(open.valid_from)} → ${open.valid_to ? fmtD(open.valid_to) : 'open'}`], ['Lead time', open.lead_time_days != null ? `${open.lead_time_days} days` : '—'], ['Minimum order', open.min_order_qty ?? '—'], ['Notes', open.notes || '—']]}
          actions={readOnly ? null : (
            <>
              <button className="pulse-btn-secondary" onClick={() => remove(open)}>Remove</button>
              {open.status === 'blocked'
                ? <button className="pulse-btn-secondary" onClick={() => reapprove(open)}>Approve again</button>
                : <button className="pulse-btn-secondary" onClick={() => block(open)}>Block</button>}
              <button className="pulse-btn-primary" onClick={() => edit(open)}>Edit</button>
            </>
          )} />
      )}

      {editor && (
        <RecordDialog title={form.id ? 'Edit Approved Vendor' : 'Approve a Vendor'} onClose={() => setEditor(false)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setEditor(false)}>Cancel</button><button className="pulse-btn-primary" onClick={save}>Save</button></>}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <label style={lbl}>Item *<select style={inp} disabled={!!form.id} value={form.item_id} onChange={e => setForm(f => ({ ...f, item_id: e.target.value }))}><option value="">Select item…</option>{items.map(i => <option key={i.id} value={i.id}>{i.item_code} — {i.item_name}</option>)}</select></label>
            <label style={lbl}>Vendor *<select style={inp} disabled={!!form.id} value={form.vendor_id} onChange={e => setForm(f => ({ ...f, vendor_id: e.target.value }))}><option value="">Select vendor…</option>{vendors.map(v => <option key={v.id} value={v.id}>{v.vendor_name}</option>)}</select></label>
            <label style={lbl}>Valid from<input type="date" style={inp} value={form.valid_from} onChange={e => setForm(f => ({ ...f, valid_from: e.target.value }))} /></label>
            <label style={lbl}>Valid to (blank = open)<input type="date" style={inp} value={form.valid_to} onChange={e => setForm(f => ({ ...f, valid_to: e.target.value }))} /></label>
            <label style={lbl}>Lead time (days)<input type="number" min="0" style={inp} value={form.lead_time_days} onChange={e => setForm(f => ({ ...f, lead_time_days: e.target.value }))} /></label>
            <label style={lbl}>Minimum order qty<input type="number" min="0" style={inp} value={form.min_order_qty} onChange={e => setForm(f => ({ ...f, min_order_qty: e.target.value }))} /></label>
          </div>
          <label style={lbl}>Approved by<input style={inp} value={form.approved_by_name} placeholder="Who qualified this vendor (e.g. QA after first-article inspection)" onChange={e => setForm(f => ({ ...f, approved_by_name: e.target.value }))} /></label>
          <label style={lbl}>Notes<textarea rows={2} style={inp} value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} /></label>
          <label style={{ ...lbl, display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={!!form.is_preferred} onChange={e => setForm(f => ({ ...f, is_preferred: e.target.checked }))} />
            Preferred vendor for this item (only one per item)
          </label>
          {form.id && <p style={{ fontSize: 12, color: '#6b7280', margin: '8px 0 0' }}>Item and vendor are fixed on an existing entry — to approve a different pair, add a new one.</p>}
        </RecordDialog>
      )}
    </PageShell>
  );
}
