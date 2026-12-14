import { useState, useEffect, useCallback } from 'react';
import { Undo2, Plus, RefreshCw, Truck, CheckCircle } from 'lucide-react';
import api from '@/services/api/client';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import { PageHero, PageShell, RecordDialog, rowOpen, Stat } from '@/components/pulse-ui';
import { useToast } from '@/context/ToastContext';
import ListFilters, { useListFilters } from '../components/ListFilters';

/**
 * Procurement → Supplier Returns (Return to Vendor).
 *
 * Built 30 Nov 26: the API, the stock movement and the return-quantity caps
 * all existed (grn.service createRTV) with no screen, so a rejected or faulty
 * delivery could only be sent back by calling the API. A return is raised
 * against a goods receipt, for at most what that receipt accepted and has not
 * already returned; the stock leaves when the return is saved.
 */
const fmtD = d => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—';
const inr = n => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const STATUS = {
  pending:    { label: 'Pending dispatch', bg: '#ede9fe', color: '#5b21b6' },
  dispatched: { label: 'Dispatched',       bg: '#dbeafe', color: '#1d4ed8' },
  closed:     { label: 'Closed (credited)', bg: '#dcfce7', color: '#15803d' },
};
const chip = s => STATUS[s] || { label: s || '—', bg: '#f3f4f6', color: '#6b7280' };
const NEXT = { pending: ['dispatched', 'Mark dispatched'], dispatched: ['closed', 'Close (credit received)'] };

export default function SupplierReturns() {
  const { readOnly } = usePageAccess();
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState(null);
  const [creating, setCreating] = useState(false);
  const [grns, setGrns] = useState([]);
  const [form, setForm] = useState({ grn_id: '', reason: '', return_date: new Date().toISOString().slice(0, 10), notes: '', lines: [] });
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState(null);   // { id, return_date, reason, notes } — pending returns only

  const load = useCallback(async () => {
    setLoading(true); setErr('');
    try {
      const r = await api.get('/procurement/rtv');
      setRows(Array.isArray(r.data) ? r.data : []);
    } catch (e) { setRows([]); setErr(e.response?.data?.error || 'Returns could not be loaded.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const openRow = async (r) => {
    try { const { data } = await api.get(`/procurement/rtv/${r.id}`); setOpen({ ...r, ...data }); }
    catch { setOpen(r); }
  };

  const startCreate = async () => {
    setForm({ grn_id: '', reason: '', return_date: new Date().toISOString().slice(0, 10), notes: '', lines: [] });
    setCreating(true);
    try {
      const r = await api.get('/procurement/grn', { params: { limit: 200 } });
      const list = Array.isArray(r.data) ? r.data : (r.data?.grns || r.data?.data || []);
      setGrns(list.filter(g => ['received', 'partial'].includes(g.status)));
    } catch { setGrns([]); }
  };

  const pickGrn = async (id) => {
    setForm(f => ({ ...f, grn_id: id, lines: [] }));
    if (!id) return;
    try {
      const { data } = await api.get(`/procurement/grn/${id}`);
      setForm(f => ({
        ...f,
        lines: (data.items || []).filter(i => i.item_id).map(i => ({
          item_id: i.item_id,
          label: [i.item_code, i.item_name].filter(Boolean).join(' — ') || `Item ${i.item_id}`,
          accepted: Math.max(0, Number(i.quantity_received || 0) - Number(i.quantity_rejected || 0)),
          rate: Number(i.rate || 0),
          quantity_returned: '',
          remarks: '',
        })),
      }));
    } catch { toast.error('Could not load that receipt'); }
  };

  const save = async () => {
    const items = form.lines.filter(l => Number(l.quantity_returned) > 0)
      .map(l => ({ item_id: l.item_id, quantity_returned: Number(l.quantity_returned), rate: l.rate, remarks: l.remarks || null }));
    if (!form.grn_id) return toast.error('Choose the goods receipt');
    if (!String(form.reason).trim()) return toast.error('Give the reason for the return');
    if (!items.length) return toast.error('Enter a return quantity on at least one line');
    setBusy(true);
    try {
      await api.post('/procurement/rtv', { grn_id: Number(form.grn_id), reason: form.reason.trim(), notes: form.notes || null, return_date: form.return_date, items });
      toast.success('Return raised — the stock has been taken out');
      setCreating(false); load();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not raise the return'); }
    finally { setBusy(false); }
  };

  const advance = async (r) => {
    const [to] = NEXT[r.status] || [];
    if (!to) return;
    const note = window.prompt(to === 'dispatched' ? 'Dispatch details (courier / DC number) — optional' : 'Credit note / debit note reference — optional') ;
    if (note === null) return;
    try {
      await api.patch(`/procurement/rtv/${r.id}/status`, { status: to, note });
      toast.success(`Return ${r.rtv_number} ${to}`);
      setOpen(null); load();
    } catch (e) { toast.error(e.response?.data?.error || 'Update failed'); }
  };

  const saveEdit = async () => {
    if (!String(edit.reason || '').trim()) return toast.error('A reason is required');
    setBusy(true);
    try {
      await api.put(`/procurement/rtv/${edit.id}`, { return_date: edit.return_date, reason: edit.reason.trim(), notes: edit.notes || null });
      toast.success('Return updated'); setEdit(null); setOpen(null); load();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not save the changes'); }
    finally { setBusy(false); }
  };
  const f = useListFilters(rows, {
    search: r => [r.rtv_number, r.vendor_name, r.grn_number, r.reason],
    selects: [
      { key: 'status', label: 'Status', plural: 'statuses', get: r => r.status, labelOf: v => chip(v).label },
      { key: 'vendor', label: 'Supplier', get: r => r.vendor_name },
    ],
    date: r => r.return_date,
  });
  const count = s => rows.filter(r => r.status === s).length;
  const TH = { textAlign: 'left', padding: '10px 12px', fontSize: 12, color: '#6b7280', fontWeight: 600, borderBottom: '1px solid #f0f0f4' };
  const TD = { padding: '10px 12px', fontSize: 13, borderBottom: '1px solid #f9f9fb' };
  const inp = { width: '100%', padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' };

  return (
    <PageShell dock={
      <PageHero icon={Undo2} eyebrow="Procurement" title="Supplier Returns"
        subtitle="Send faulty or excess goods back to the supplier against the receipt they came in on"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={load}><RefreshCw size={14} /></button>
          {!readOnly && <button className="plh-cta" onClick={startCreate}><Plus size={14} /> New Return</button>}
        </>} />
    }>
      {readOnly && <ReadOnlyBanner />}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
        <Stat icon={Undo2} label="Pending dispatch" value={count('pending')} />
        <Stat icon={Truck} label="Dispatched" value={count('dispatched')} />
        <Stat icon={CheckCircle} label="Closed" value={count('closed')} />
      </div>
      {err && <div style={{ padding: 12, background: '#fef2f2', color: '#991b1b', borderRadius: 8, marginBottom: 12 }}>{err}</div>}
      <ListFilters f={f} placeholder="Search return, supplier, receipt, reason…" />
      <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Return #', 'Date', 'Supplier', 'Receipt', 'Reason', 'Status', ''].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
          <tbody>
            {loading && <tr><td colSpan={7} style={{ ...TD, color: '#9ca3af' }}>Loading…</td></tr>}
            {!loading && !f.rows.length && <tr><td colSpan={7} style={{ ...TD, color: '#9ca3af', textAlign: 'center', padding: 32 }}>{rows.length ? 'No return matches the filters.' : 'No supplier returns yet.'}</td></tr>}
            {f.rows.map(r => (
              <tr key={r.id} {...rowOpen(() => openRow(r))}>
                <td style={{ ...TD, fontFamily: 'monospace' }}>{r.rtv_number}</td>
                <td style={TD}>{fmtD(r.return_date)}</td>
                <td style={TD}>{r.vendor_name || '—'}</td>
                <td style={TD}>{r.grn_number || '—'}</td>
                <td style={{ ...TD, maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.reason || '—'}</td>
                <td style={TD}><span style={{ padding: '2px 10px', borderRadius: 12, fontSize: 12, fontWeight: 600, background: chip(r.status).bg, color: chip(r.status).color }}>{chip(r.status).label}</span></td>
                <td style={TD}>{!readOnly && NEXT[r.status] && <button className="pulse-btn-secondary" style={{ fontSize: 12, padding: '3px 10px' }} onClick={() => advance(r)}>{NEXT[r.status][1]}</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {open && (
        <RecordDialog title={open.rtv_number} subtitle={open.vendor_name} badge={chip(open.status).label} onClose={() => setOpen(null)}
          fields={[['Return date', fmtD(open.return_date)], ['Goods receipt', open.grn_number || '—'], ['Reason', open.reason || '—'], ['Notes', open.notes || '—']]}
          actions={!readOnly ? (<>
            {open.status === 'pending' && <button className="pulse-btn-secondary" onClick={() => setEdit({ id: open.id, return_date: String(open.return_date || '').slice(0, 10), reason: open.reason || '', notes: open.notes || '' })}>Edit</button>}
            {NEXT[open.status] && <button className="pulse-btn-primary" onClick={() => advance(open)}>{NEXT[open.status][1]}</button>}
          </>) : null}>
          <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 8 }}>
            <thead><tr>{['Item', 'Qty returned', 'Rate', 'Value'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
            <tbody>
              {(open.items || []).map(i => (
                <tr key={i.id}><td style={TD}>{[i.item_code, i.item_name].filter(Boolean).join(' — ')}</td><td style={TD}>{Number(i.quantity_returned)}</td><td style={TD}>{inr(i.rate)}</td><td style={TD}>{inr(Number(i.quantity_returned) * Number(i.rate || 0))}</td></tr>
              ))}
              {!(open.items || []).length && <tr><td colSpan={4} style={{ ...TD, color: '#9ca3af' }}>No lines recorded.</td></tr>}
            </tbody>
          </table>
        </RecordDialog>
      )}

      {edit && (
        <RecordDialog title="Edit Supplier Return" onClose={() => setEdit(null)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setEdit(null)}>Cancel</button><button className="pulse-btn-primary" disabled={busy} onClick={saveEdit}>{busy ? 'Saving…' : 'Save changes'}</button></>}>
          <label style={{ display: 'block', fontSize: 12, color: '#6b7280' }}>Return date
            <input type="date" style={inp} value={edit.return_date} max={new Date().toISOString().slice(0, 10)} onChange={e => setEdit(x => ({ ...x, return_date: e.target.value }))} />
          </label>
          <label style={{ display: 'block', fontSize: 12, color: '#6b7280', marginTop: 12 }}>Reason *
            <input style={inp} value={edit.reason} onChange={e => setEdit(x => ({ ...x, reason: e.target.value }))} />
          </label>
          <label style={{ display: 'block', fontSize: 12, color: '#6b7280', marginTop: 12 }}>Notes
            <textarea rows={2} style={inp} value={edit.notes} onChange={e => setEdit(x => ({ ...x, notes: e.target.value }))} />
          </label>
          <p style={{ fontSize: 12, color: '#6b7280', margin: '10px 0 0' }}>Quantities cannot be changed here: the stock already left when the return was raised. To send more back, raise another return.</p>
        </RecordDialog>
      )}

      {creating && (
        <RecordDialog title="New Supplier Return" width={720} onClose={() => setCreating(false)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setCreating(false)}>Cancel</button><button className="pulse-btn-primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Raise Return'}</button></>}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <label style={{ fontSize: 12, color: '#6b7280' }}>Goods receipt *
              <select style={inp} value={form.grn_id} onChange={e => pickGrn(e.target.value)}>
                <option value="">Select receipt…</option>
                {grns.map(g => <option key={g.id} value={g.id}>{g.grn_number} · {g.po_number || 'no PO'} · {fmtD(g.received_date)}</option>)}
              </select>
            </label>
            <label style={{ fontSize: 12, color: '#6b7280' }}>Return date
              <input type="date" style={inp} value={form.return_date} onChange={e => setForm(f => ({ ...f, return_date: e.target.value }))} />
            </label>
          </div>
          <label style={{ display: 'block', fontSize: 12, color: '#6b7280', marginTop: 12 }}>Reason *
            <input style={inp} value={form.reason} placeholder="e.g. Damaged in transit, wrong part supplied" onChange={e => setForm(f => ({ ...f, reason: e.target.value }))} />
          </label>
          {form.lines.length > 0 && (
            <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 12 }}>
              <thead><tr>{['Item', 'Accepted', 'Return qty', 'Remarks'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
              <tbody>
                {form.lines.map((l, i) => (
                  <tr key={l.item_id}>
                    <td style={TD}>{l.label}</td>
                    <td style={TD}>{l.accepted}</td>
                    <td style={TD}><input type="number" min="0" max={l.accepted} step="any" style={{ ...inp, width: 90 }} value={l.quantity_returned}
                      onChange={e => setForm(f => ({ ...f, lines: f.lines.map((x, j) => j === i ? { ...x, quantity_returned: e.target.value } : x) }))} /></td>
                    <td style={TD}><input style={inp} value={l.remarks} onChange={e => setForm(f => ({ ...f, lines: f.lines.map((x, j) => j === i ? { ...x, remarks: e.target.value } : x) }))} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {form.grn_id && !form.lines.length && <p style={{ fontSize: 13, color: '#9ca3af' }}>This receipt has no item lines that can be returned.</p>}
          <label style={{ display: 'block', fontSize: 12, color: '#6b7280', marginTop: 12 }}>Notes
            <textarea rows={2} style={inp} value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} />
          </label>
          <p style={{ fontSize: 12, color: '#6b7280', margin: '10px 0 0' }}>The returned quantity leaves stock as soon as the return is saved. You can return at most what the receipt accepted and has not already returned.</p>
        </RecordDialog>
      )}
    </PageShell>
  );
}
