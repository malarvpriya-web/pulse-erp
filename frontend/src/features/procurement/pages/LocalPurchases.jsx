import { useState, useEffect, useCallback } from 'react';
import { Store, Plus, RefreshCw, CheckCircle, XCircle, Receipt } from 'lucide-react';
import api from '@/services/api/client';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import { PageHero, PageShell, RecordDialog, rowOpen, Stat } from '@/components/pulse-ui';
import { useToast } from '@/context/ToastContext';
import ListFilters, { useListFilters } from '../components/ListFilters';

/**
 * Procurement → Local Purchases — small or urgent buys made outside the PO
 * process (cash / petty purchases from a local shop).
 *
 * Built 30 Nov 26: create + list existed in the API with no screen. A local
 * purchase is pending until someone other than the requester approves it; the
 * bill is then marked received so off-PO spend can be reconciled.
 */
const fmtD = d => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—';
const inr = n => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const STATUS = {
  pending:  { label: 'Pending approval', bg: '#ede9fe', color: '#5b21b6' },
  approved: { label: 'Approved',         bg: '#dcfce7', color: '#15803d' },
  rejected: { label: 'Rejected',         bg: '#fee2e2', color: '#b91c1c' },
};
const chip = s => STATUS[s] || { label: s || '—', bg: '#f3f4f6', color: '#6b7280' };
const blank = () => ({ request_date: new Date().toISOString().slice(0, 10), description: '', vendor_name_text: '', amount: '', notes: '' });

export default function LocalPurchases() {
  const { readOnly } = usePageAccess();
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState(null);
  const [editor, setEditor] = useState(null);   // { id? } while the form is open
  const [form, setForm] = useState(blank());
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setErr('');
    try { const r = await api.get('/procurement/local-purchase'); setRows(Array.isArray(r.data) ? r.data : []); }
    catch (e) { setRows([]); setErr(e.response?.data?.error || 'Local purchases could not be loaded.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const startEdit = (r) => {
    setForm(r ? { request_date: String(r.request_date || '').slice(0, 10), description: r.description || '', vendor_name_text: r.vendor_name_text || '', amount: r.amount || '', notes: r.notes || '' } : blank());
    setEditor(r ? { id: r.id, number: r.request_number } : {});
    setOpen(null);
  };

  const save = async () => {
    if (!String(form.description).trim()) return toast.error('Say what was bought');
    if (!(Number(form.amount) > 0)) return toast.error('Enter the amount');
    setBusy(true);
    try {
      if (editor?.id) await api.put(`/procurement/local-purchase/${editor.id}`, form);
      else await api.post('/procurement/local-purchase', form);
      toast.success(editor?.id ? 'Local purchase updated' : 'Local purchase raised for approval');
      setEditor(null); load();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not save'); }
    finally { setBusy(false); }
  };

  const decide = async (r, decision) => {
    let reason;
    if (decision === 'rejected') {
      reason = window.prompt('Why is this local purchase being rejected?');
      if (reason === null) return;
      if (!reason.trim()) return toast.error('A reason is required');
    }
    try {
      await api.patch(`/procurement/local-purchase/${r.id}/decision`, { decision, reason });
      toast.success(`${r.request_number} ${decision}`); setOpen(null); load();
    } catch (e) { toast.error(e.response?.data?.message || e.response?.data?.error || 'Update failed'); }
  };

  const billReceived = async (r) => {
    try { await api.patch(`/procurement/local-purchase/${r.id}/bill-received`); toast.success('Bill marked received'); setOpen(null); load(); }
    catch (e) { toast.error(e.response?.data?.error || 'Update failed'); }
  };

  const f = useListFilters(rows, {
    search: r => [r.request_number, r.description, r.vendor_name_text, r.notes],
    selects: [
      { key: 'status', label: 'Status', plural: 'statuses', get: r => r.status, labelOf: v => chip(v).label },
      { key: 'bill', label: 'Bill', get: r => (r.bill_status === 'received' ? 'received' : 'awaited'),
        options: [{ value: 'received', label: 'Bill received' }, { value: 'awaited', label: 'Bill awaited' }] },
    ],
    date: r => r.request_date,
  });
  const shown = f.rows;
  const setFStatus = v => f.setSel('status', v);
  const sum = s => rows.filter(r => r.status === s).reduce((a, r) => a + Number(r.amount || 0), 0);
  const TH = { textAlign: 'left', padding: '10px 12px', fontSize: 12, color: '#6b7280', fontWeight: 600, borderBottom: '1px solid #f0f0f4' };
  const TD = { padding: '10px 12px', fontSize: 13, borderBottom: '1px solid #f9f9fb' };
  const inp = { width: '100%', padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' };

  const actionsFor = (r) => readOnly ? null : (
    <>
      {r.status === 'pending' && <button className="pulse-btn-secondary" onClick={() => startEdit(r)}>Edit</button>}
      {r.status === 'pending' && <button className="pulse-btn-secondary" onClick={() => decide(r, 'rejected')}><XCircle size={13} /> Reject</button>}
      {r.status === 'pending' && <button className="pulse-btn-primary" onClick={() => decide(r, 'approved')}><CheckCircle size={13} /> Approve</button>}
      {r.status === 'approved' && r.bill_status !== 'received' && <button className="pulse-btn-primary" onClick={() => billReceived(r)}><Receipt size={13} /> Bill received</button>}
    </>
  );

  return (
    <PageShell dock={
      <PageHero icon={Store} eyebrow="Procurement" title="Local Purchases"
        subtitle="Small or urgent buys made outside the purchase-order process — approved by someone other than the buyer"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={load}><RefreshCw size={14} /></button>
          {!readOnly && <button className="plh-cta" onClick={() => startEdit(null)}><Plus size={14} /> New Local Purchase</button>}
        </>} />
    }>
      {readOnly && <ReadOnlyBanner />}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
        <Stat icon={Store} label="Pending approval" value={inr(sum('pending'))} onClick={() => setFStatus('pending')} />
        <Stat icon={CheckCircle} label="Approved" value={inr(sum('approved'))} onClick={() => setFStatus('approved')} />
        <Stat icon={Receipt} label="Bills awaited" value={rows.filter(r => r.status === 'approved' && r.bill_status !== 'received').length} />
        <Stat icon={XCircle} label="Rejected" value={rows.filter(r => r.status === 'rejected').length} onClick={() => setFStatus('rejected')} />
      </div>
      <ListFilters f={f} placeholder="Search number, item, shop…" />
      {err && <div style={{ padding: 12, background: '#fef2f2', color: '#991b1b', borderRadius: 8, marginBottom: 12 }}>{err}</div>}
      <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Number', 'Date', 'What was bought', 'Shop / vendor', 'Amount', 'Status', 'Bill'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
          <tbody>
            {loading && <tr><td colSpan={7} style={{ ...TD, color: '#9ca3af' }}>Loading…</td></tr>}
            {!loading && !shown.length && <tr><td colSpan={7} style={{ ...TD, color: '#9ca3af', textAlign: 'center', padding: 32 }}>{rows.length ? 'No purchase matches the filters.' : 'No local purchases.'}</td></tr>}
            {shown.map(r => (
              <tr key={r.id} {...rowOpen(() => setOpen(r))}>
                <td style={{ ...TD, fontFamily: 'monospace' }}>{r.request_number}</td>
                <td style={TD}>{fmtD(r.request_date)}</td>
                <td style={{ ...TD, maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.description}</td>
                <td style={TD}>{r.vendor_name_text || '—'}</td>
                <td style={{ ...TD, fontWeight: 600 }}>{inr(r.amount)}</td>
                <td style={TD}><span style={{ padding: '2px 10px', borderRadius: 12, fontSize: 12, fontWeight: 600, background: chip(r.status).bg, color: chip(r.status).color }}>{chip(r.status).label}</span></td>
                <td style={TD}>{r.bill_status === 'received' ? 'Received' : 'Awaited'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {open && (
        <RecordDialog title={open.request_number} subtitle={open.vendor_name_text} badge={chip(open.status).label} onClose={() => setOpen(null)}
          fields={[['Date', fmtD(open.request_date)], ['What was bought', open.description], ['Shop / vendor', open.vendor_name_text || '—'], ['Amount', inr(open.amount)], ['Bill', open.bill_status === 'received' ? 'Received' : 'Awaited'], ['Notes', open.notes || '—']]}
          actions={actionsFor(open)} />
      )}

      {editor && (
        <RecordDialog title={editor.id ? `Edit ${editor.number}` : 'New Local Purchase'} onClose={() => setEditor(null)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setEditor(null)}>Cancel</button><button className="pulse-btn-primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button></>}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <label style={{ fontSize: 12, color: '#6b7280' }}>Date<input type="date" style={inp} value={form.request_date} onChange={e => setForm(f => ({ ...f, request_date: e.target.value }))} /></label>
            <label style={{ fontSize: 12, color: '#6b7280' }}>Amount (₹) *<input type="number" min="0" step="0.01" style={inp} value={form.amount} onChange={e => setForm(f => ({ ...f, amount: e.target.value }))} /></label>
          </div>
          <label style={{ display: 'block', fontSize: 12, color: '#6b7280', marginTop: 12 }}>What was bought, and why *<input style={inp} value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} /></label>
          <label style={{ display: 'block', fontSize: 12, color: '#6b7280', marginTop: 12 }}>Shop / vendor<input style={inp} value={form.vendor_name_text} onChange={e => setForm(f => ({ ...f, vendor_name_text: e.target.value }))} /></label>
          <label style={{ display: 'block', fontSize: 12, color: '#6b7280', marginTop: 12 }}>Notes<textarea rows={2} style={inp} value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} /></label>
        </RecordDialog>
      )}
    </PageShell>
  );
}
