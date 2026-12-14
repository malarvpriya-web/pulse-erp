import { useState, useEffect, useCallback } from 'react';
import { FileSignature, Plus, RefreshCw } from 'lucide-react';
import api from '@/services/api/client';
import { usePageAccess } from '@/hooks/usePageAccess';
import { PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import { useToast } from '@/context/ToastContext';
import ListFilters, { useListFilters } from '../components/ListFilters';

/**
 * Vendor Center → Rate Contracts (10 Dec 26).
 *
 * One contract = one agreed price for one item from one vendor, between two
 * dates, optionally capped at a quantity. Once approved, a purchase order line
 * that picks the contract is priced from it (rateContract.service.js forces the
 * rate and GST server-side) and its quantity counts against the cap.
 *
 * Draft → (approve, by someone other than the maker) → Active → Cancelled.
 * "Expired" and "Scheduled" are worked out from the dates; they are not stored.
 */
const fmtD = d => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—';
const INR = n => n == null || n === '' ? '—' : `₹${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const today = () => new Date().toISOString().slice(0, 10);
const plusDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const blank = () => ({ id: null, status: 'draft', vendor_id: '', item_id: '', rate: '', tax_rate: '18', currency: 'INR', valid_from: today(), valid_to: plusDays(365), max_qty: '', min_order_qty: '', lead_time_days: '', payment_terms: '', notes: '' });
const CHIP = {
  draft:     { label: 'Draft',     bg: '#f3f4f6', color: '#374151' },
  active:    { label: 'Active',    bg: '#dcfce7', color: '#15803d' },
  scheduled: { label: 'Scheduled', bg: '#ede9fe', color: '#5b21b6' },
  expired:   { label: 'Expired',   bg: '#fef3c7', color: '#92400e' },
  cancelled: { label: 'Cancelled', bg: '#fee2e2', color: '#b91c1c' },
};
const chip = s => CHIP[s] || CHIP.draft;

export default function RateContracts({ embedded = false }) {
  const { readOnly } = usePageAccess();
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [items, setItems] = useState([]);
  const [vendors, setVendors] = useState([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(null);
  const [editor, setEditor] = useState(false);
  const [form, setForm] = useState(blank());
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/procurement/rate-contracts'); setRows(Array.isArray(r.data) ? r.data : []); }
    catch { setRows([]); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => {
    load();
    api.get('/inventory/items').then(r => setItems(Array.isArray(r.data) ? r.data : (r.data?.items || []))).catch(() => {});
    api.get('/procurement/vendors').then(r => setVendors(Array.isArray(r.data) ? r.data : (r.data?.vendors || []))).catch(() => {});
  }, [load]);

  const openRow = async (r) => {
    setOpen(r);
    try { const { data } = await api.get(`/procurement/rate-contracts/${r.id}`); setOpen(data); } catch { /* keep the list row */ }
  };

  const edit = (r) => {
    setForm(r ? {
      id: r.id, status: r.status, vendor_id: String(r.vendor_id), item_id: String(r.item_id),
      rate: r.rate ?? '', tax_rate: r.tax_rate ?? '', currency: r.currency || 'INR',
      valid_from: String(r.valid_from || '').slice(0, 10), valid_to: String(r.valid_to || '').slice(0, 10),
      max_qty: r.max_qty ?? '', min_order_qty: r.min_order_qty ?? '', lead_time_days: r.lead_time_days ?? '',
      payment_terms: r.payment_terms || '', notes: r.notes || '',
    } : blank());
    setOpen(null); setEditor(true);
  };
  const locked = form.id && form.status !== 'draft';

  const save = async () => {
    if (!form.vendor_id || !form.item_id) return toast.error('Choose the vendor and the item');
    if (!(Number(form.rate) > 0)) return toast.error('Enter the agreed rate');
    if (form.valid_to < form.valid_from) return toast.error('Valid to cannot be before valid from');
    setSaving(true);
    try {
      let body = Object.fromEntries(Object.entries(form).filter(([k]) => !['id', 'status'].includes(k)).map(([k, v]) => [k, v === '' ? null : v]));
      // An active contract only takes the fields the server lets change.
      if (locked) body = Object.fromEntries(Object.entries(body).filter(([k]) => ['valid_to', 'max_qty', 'min_order_qty', 'lead_time_days', 'payment_terms', 'notes'].includes(k)));
      if (form.id) await api.put(`/procurement/rate-contracts/${form.id}`, body);
      else await api.post('/procurement/rate-contracts', body);
      toast.success(form.id ? 'Rate contract updated' : 'Rate contract saved as draft — it needs approval before orders can use it');
      setEditor(false); load();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not save'); }
    finally { setSaving(false); }
  };

  const approve = async (r) => {
    try { await api.patch(`/procurement/rate-contracts/${r.id}/approve`, {}); toast.success(`${r.contract_number} is active`); setOpen(null); load(); }
    catch (e) { toast.error(e.response?.data?.error || 'Could not approve'); }
  };
  const cancel = async (r) => {
    const reason = window.prompt(`Why is ${r.contract_number} being cancelled? Orders already placed keep their price.`);
    if (reason === null) return;
    if (!reason.trim()) return toast.error('A reason is required');
    try { await api.patch(`/procurement/rate-contracts/${r.id}/cancel`, { reason }); toast.success('Cancelled'); setOpen(null); load(); }
    catch (e) { toast.error(e.response?.data?.error || 'Could not cancel'); }
  };

  const f = useListFilters(rows, {
    search: r => [r.contract_number, r.vendor_name, r.item_code, r.item_name, r.payment_terms],
    selects: [
      { key: 'status', label: 'Status', plural: 'statuses', get: r => r.effective_status, labelOf: v => chip(v).label },
      { key: 'vendor', label: 'Vendor', get: r => r.vendor_name },
      { key: 'item', label: 'Item', get: r => r.item_name },
    ],
    date: r => r.valid_from,
  });
  const shown = f.rows;
  const active = rows.filter(r => r.effective_status === 'active').length;
  const expiring = rows.filter(r => r.effective_status === 'active' && String(r.valid_to).slice(0, 10) <= plusDays(30)).length;
  const drafts = rows.filter(r => r.status === 'draft').length;

  const TH = { textAlign: 'left', padding: '10px 12px', fontSize: 12, color: '#6b7280', fontWeight: 600, borderBottom: '1px solid #f0f0f4' };
  const TD = { padding: '10px 12px', fontSize: 13, borderBottom: '1px solid #f9f9fb' };
  const inp = { width: '100%', padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' };
  const lbl = { display: 'block', fontSize: 12, color: '#6b7280', marginTop: 10 };
  const set = k => e => setForm(p => ({ ...p, [k]: e.target.value }));
  const usage = r => r.max_qty != null
    ? `${Number(r.ordered_qty || 0)} of ${Number(r.max_qty)} ${r.unit_of_measure || ''}`.trim()
    : `${Number(r.ordered_qty || 0)} ordered · no cap`;

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={FileSignature} eyebrow="Procurement" title="Rate Contracts" subtitle="Agreed prices per vendor and item, used automatically on purchase orders" />
    )}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
        {[['Active', active, 'active'], ['Expiring in 30 days', expiring, 'active'], ['Awaiting approval', drafts, 'draft']].map(([l, v, s]) => (
          <button key={l} type="button" onClick={() => f.setSel('status', s)}
            style={{ background: '#fff', border: '1px solid #f0f0f4', borderRadius: 10, padding: '8px 14px', cursor: 'pointer', textAlign: 'left' }}>
            <div style={{ fontSize: 11, color: '#6b7280' }}>{l}</div>
            <div style={{ fontSize: 20, fontWeight: 700, color: '#111827' }}>{v}</div>
          </button>
        ))}
        <div style={{ flex: 1 }} />
        <button className="pulse-btn-secondary" onClick={load} title="Refresh"><RefreshCw size={13} /></button>
        {!readOnly && <button className="pulse-btn-primary" onClick={() => edit(null)}><Plus size={13} /> New Rate Contract</button>}
      </div>
      <ListFilters f={f} placeholder="Search contract no., vendor, item…" />
      <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Contract', 'Vendor', 'Item', 'Rate', 'GST', 'Valid', 'Used', 'Status'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
          <tbody>
            {loading && <tr><td colSpan={8} style={{ ...TD, color: '#9ca3af' }}>Loading…</td></tr>}
            {!loading && !shown.length && <tr><td colSpan={8} style={{ ...TD, color: '#9ca3af', textAlign: 'center', padding: 32 }}>{rows.length ? 'No contract matches the filters.' : 'No rate contracts yet.'}</td></tr>}
            {shown.map(r => {
              const st = chip(r.effective_status);
              return (
                <tr key={r.id} {...rowOpen(() => openRow(r))}>
                  <td style={{ ...TD, fontWeight: 600 }}>{r.contract_number}</td>
                  <td style={TD}>{r.vendor_name}</td>
                  <td style={TD}>{[r.item_code, r.item_name].filter(Boolean).join(' — ')}</td>
                  <td style={TD}>{INR(r.rate)}{r.unit_of_measure ? <span style={{ color: '#9ca3af' }}> / {r.unit_of_measure}</span> : null}</td>
                  <td style={TD}>{r.tax_rate != null ? `${Number(r.tax_rate)}%` : '—'}</td>
                  <td style={TD}>{fmtD(r.valid_from)} → {fmtD(r.valid_to)}</td>
                  <td style={TD}>{usage(r)}</td>
                  <td style={TD}><span style={{ padding: '2px 10px', borderRadius: 12, fontSize: 12, fontWeight: 600, background: st.bg, color: st.color }}>{st.label}</span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {open && (
        <RecordDialog title={`${open.contract_number} — ${open.vendor_name}`} subtitle={[open.item_code, open.item_name].filter(Boolean).join(' — ')}
          badge={chip(open.effective_status).label} onClose={() => setOpen(null)} width={720}
          fields={[
            ['Rate', `${INR(open.rate)}${open.unit_of_measure ? ` / ${open.unit_of_measure}` : ''} + GST ${Number(open.tax_rate ?? 0)}%`],
            ['Valid', `${fmtD(open.valid_from)} → ${fmtD(open.valid_to)}`],
            ['Quantity cap', open.max_qty != null ? `${Number(open.max_qty)} (${Number(open.remaining_qty ?? 0)} left)` : 'No cap'],
            ['Ordered so far', Number(open.ordered_qty || 0)],
            ['Minimum order', open.min_order_qty ?? '—'],
            ['Lead time', open.lead_time_days != null ? `${open.lead_time_days} days` : '—'],
            ['Payment terms', open.payment_terms || '—'],
            ['Approved', open.approved_at ? fmtD(open.approved_at) : '—'],
            ['Notes', open.notes || '—'],
          ]}
          actions={readOnly ? null : (
            <>
              {['draft', 'active'].includes(open.status) && <button className="pulse-btn-secondary" onClick={() => cancel(open)}>Cancel contract</button>}
              {open.status === 'draft' && <button className="pulse-btn-secondary" onClick={() => approve(open)}>Approve</button>}
              {['draft', 'active'].includes(open.status) && <button className="pulse-btn-primary" onClick={() => edit(open)}>Edit</button>}
            </>
          )}>
          <div style={{ marginTop: 14 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: '#374151', marginBottom: 6 }}>Orders priced from this contract</div>
            {Array.isArray(open.orders) && open.orders.length ? (
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr>{['PO', 'Date', 'Status', 'Qty', 'Rate'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
                <tbody>{open.orders.map((o, i) => (
                  <tr key={`${o.po_id}-${i}`}>
                    <td style={TD}>{o.po_number}</td><td style={TD}>{fmtD(o.order_date)}</td>
                    <td style={TD}>{String(o.status || '').replace(/_/g, ' ')}</td><td style={TD}>{Number(o.quantity)}</td><td style={TD}>{INR(o.rate)}</td>
                  </tr>
                ))}</tbody>
              </table>
            ) : <div style={{ fontSize: 12, color: '#9ca3af' }}>{Array.isArray(open.orders) ? 'No order has used it yet.' : 'Loading…'}</div>}
          </div>
        </RecordDialog>
      )}

      {editor && (
        <RecordDialog title={form.id ? 'Edit Rate Contract' : 'New Rate Contract'} onClose={() => setEditor(false)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setEditor(false)}>Cancel</button><button className="pulse-btn-primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</button></>}>
          {locked && <p style={{ fontSize: 12, color: '#92400e', background: '#fef3c7', borderRadius: 6, padding: '8px 10px', margin: '0 0 6px' }}>This contract is active: orders were priced from it, so vendor, item, rate, GST and start date are fixed. To change the price, cancel it and raise a new one.</p>}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <label style={lbl}>Vendor *<select style={inp} disabled={locked} value={form.vendor_id} onChange={set('vendor_id')}><option value="">Select vendor…</option>{vendors.map(v => <option key={v.id} value={v.id}>{v.vendor_name}</option>)}</select></label>
            <label style={lbl}>Item *<select style={inp} disabled={locked} value={form.item_id} onChange={set('item_id')}><option value="">Select item…</option>{items.map(i => <option key={i.id} value={i.id}>{i.item_code} — {i.item_name}</option>)}</select></label>
            <label style={lbl}>Agreed rate (₹, before GST) *<input type="number" min="0" step="0.01" style={inp} disabled={locked} value={form.rate} onChange={set('rate')} /></label>
            <label style={lbl}>GST %<select style={inp} disabled={locked} value={String(form.tax_rate)} onChange={set('tax_rate')}>{['0', '5', '12', '18', '28'].map(t => <option key={t} value={t}>{t}%</option>)}</select></label>
            <label style={lbl}>Valid from *<input type="date" style={inp} disabled={locked} value={form.valid_from} onChange={set('valid_from')} /></label>
            <label style={lbl}>Valid to *<input type="date" style={inp} value={form.valid_to} onChange={set('valid_to')} /></label>
            <label style={lbl}>Quantity cap (blank = no cap)<input type="number" min="0" style={inp} value={form.max_qty} onChange={set('max_qty')} /></label>
            <label style={lbl}>Minimum order qty<input type="number" min="0" style={inp} value={form.min_order_qty} onChange={set('min_order_qty')} /></label>
            <label style={lbl}>Lead time (days)<input type="number" min="0" style={inp} value={form.lead_time_days} onChange={set('lead_time_days')} /></label>
            <label style={lbl}>Payment terms<input style={inp} value={form.payment_terms} placeholder="e.g. 30 days from invoice" onChange={set('payment_terms')} /></label>
          </div>
          <label style={lbl}>Notes<textarea rows={2} style={inp} value={form.notes} onChange={set('notes')} /></label>
        </RecordDialog>
      )}
    </PageShell>
  );
}
