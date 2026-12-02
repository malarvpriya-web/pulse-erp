import { useState, useEffect, useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Plus, Search, X, Download, RefreshCw, Pencil, Trash2, Send, Ban } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { useFY } from '@/context/FYContext';
import { rowOpen, RecordDialog } from '@/components/pulse-ui';
import { today } from '../financeUtils';
import { fmtDate, dayOf, money, billStatus, statusStyle, statusLabel, errText, downloadCsv } from '../components/payables/payablesUtils';

/**
 * Payables › Debit Notes — the ONE debit-note screen (2 Dec 26).
 *
 * There were two (an inline copy in PayablesPage and this file), both on a
 * free-text supplier with a typed total, no link to the bill being corrected,
 * no edit and no delete — and Issue always failed on the server. Now: pick the
 * supplier and (optionally) the approved bill, enter the taxable value and GST
 * rate; the total is computed. Issuing posts Dr AP / Cr expense + input GST and
 * takes the note off the bill's balance; cancelling an issued note reverses
 * both. ?bill=<id> (from a bill's "Raise debit note") opens the form for it.
 */

const REASONS = {
  purchase_return: 'Purchase return', price_revision: 'Price revision', short_supply: 'Short supply',
  quality_rejection: 'Quality rejection', other: 'Other',
};
const GST_RATES = [0, 5, 12, 18, 28];
const inp = { padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 7, fontSize: 13, background: '#fff', width: '100%', boxSizing: 'border-box' };
const btn = { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 14px', borderRadius: 7, border: '1px solid #e5e7eb', background: '#fff', color: '#374151', fontSize: 13, cursor: 'pointer' };
const btnPrimary = { ...btn, background: 'var(--color-primary, #6B3FDB)', color: '#fff', border: 'none', fontWeight: 600 };
const mini = (bg, color) => ({ padding: '4px 9px', borderRadius: 6, background: bg, color, fontWeight: 600, fontSize: 11, border: 'none', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4 });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const blank = () => ({ id: null, party_id: '', original_bill_id: '', debit_note_date: today(), reason: 'purchase_return', taxable_value: '', gst_rate: 18, gst_type: 'intra', party_gstin: '', itc_reversal: true, notes: '' });

export default function DebitNotes() {
  const toast = useToast();
  const { fyParams } = useFY();
  const [sp, setSp] = useSearchParams();
  const [notes, setNotes] = useState([]);
  const [kpis, setKpis] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [suppliers, setSuppliers] = useState([]);
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [from, setFrom] = useState(fyParams.fyStart);
  const [to, setTo] = useState(fyParams.fyEnd);
  const [form, setForm] = useState(null);
  const [bills, setBills] = useState([]);
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(null);
  const [cancelFor, setCancelFor] = useState(null);

  useEffect(() => { setFrom(fyParams.fyStart); setTo(fyParams.fyEnd); }, [fyParams.fyStart, fyParams.fyEnd]);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const params = { from: from || undefined, to: to || undefined, status: status || undefined, party_name: q.trim() || undefined };
      const [l, k] = await Promise.all([api.get('/finance/debit-notes', { params }), api.get('/finance/debit-notes/kpis')]);
      setNotes(l.data?.data ?? []);
      setKpis(k.data?.data ?? null);
    } catch (e) {
      setError(errText(e, 'Could not load debit notes.'));
    } finally { setLoading(false); }
  }, [from, to, status, q]);
  useEffect(() => { const t = setTimeout(load, q ? 300 : 0); return () => clearTimeout(t); }, [load, q]);

  useEffect(() => {
    api.get('/finance/parties', { params: { party_type: 'Supplier' } }).then(r => setSuppliers(Array.isArray(r.data) ? r.data : [])).catch(() => {});
  }, []);

  const loadBills = (partyId) => {
    setBills([]);
    if (!partyId) return Promise.resolve([]);
    return api.get('/finance/bills', { params: { supplier_id: partyId } }).then(r => {
      const posted = (Array.isArray(r.data) ? r.data : []).filter(b => !['draft', 'pending', 'rejected', 'cancelled'].includes(billStatus(b)));
      setBills(posted);
      return posted;
    }).catch(() => []);
  };

  // ?bill=<id> → new note for that bill.
  useEffect(() => {
    const billId = sp.get('bill');
    if (!billId) return;
    api.get(`/finance/bills/${billId}`).then(r => {
      const b = r.data;
      setForm({ ...blank(), party_id: b.supplier_id || '', original_bill_id: String(b.id), gst_type: Number(b.igst) > 0 ? 'inter' : 'intra', party_gstin: b.supplier_gstin || '' });
      loadBills(b.supplier_id);
    }).catch(() => toast.error('Could not open that bill'));
    const next = new URLSearchParams(sp); next.delete('bill');
    setSp(next, { replace: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const calc = useMemo(() => {
    if (!form) return null;
    const t = r2(form.taxable_value);
    const g = r2(t * (Number(form.gst_rate) || 0) / 100);
    const cgst = form.gst_type === 'intra' ? r2(g / 2) : 0;
    const sgst = form.gst_type === 'intra' ? r2(g - cgst) : 0;
    const igst = form.gst_type === 'inter' ? g : 0;
    return { t, cgst, sgst, igst, total: r2(t + cgst + sgst + igst) };
  }, [form]);

  const openEdit = (n) => {
    const t = Number(n.taxable_value) || 0;
    const g = Number(n.cgst || 0) + Number(n.sgst || 0) + Number(n.igst || 0);
    const rate = t > 0 ? Math.round((g / t) * 10000) / 100 : 0;
    setForm({ id: n.id, party_id: n.party_id || '', original_bill_id: n.original_bill_id ? String(n.original_bill_id) : '', debit_note_date: dayOf(n.debit_note_date) || today(),
      reason: n.reason, taxable_value: t, gst_rate: GST_RATES.includes(rate) ? rate : rate, gst_type: Number(n.igst) > 0 ? 'inter' : 'intra',
      party_gstin: n.party_gstin || '', itc_reversal: n.itc_reversal !== false, notes: n.notes || '' });
    loadBills(n.party_id);
  };

  const save = async () => {
    if (!form.party_id) { toast.error('Select the supplier'); return; }
    if (!(calc.t > 0)) { toast.error('Enter the taxable value'); return; }
    setSaving(true);
    const body = { party_id: form.party_id, original_bill_id: form.original_bill_id || null, debit_note_date: form.debit_note_date, reason: form.reason,
      taxable_value: calc.t, cgst: calc.cgst, sgst: calc.sgst, igst: calc.igst, party_gstin: form.party_gstin, itc_reversal: form.itc_reversal, notes: form.notes };
    try {
      const r = form.id ? await api.put(`/finance/debit-notes/${form.id}`, body) : await api.post('/finance/debit-notes', body);
      toast.success(`${r.data.data.debit_note_number} saved as draft`);
      setForm(null); load();
    } catch (e) { toast.error(errText(e, 'Could not save the debit note')); }
    finally { setSaving(false); }
  };

  const issue = async (n) => {
    if (!window.confirm(`Issue ${n.debit_note_number} for ${money(n.total_amount)}? It posts to the ledger${n.original_bill_number ? ` and reduces ${n.original_bill_number}'s balance` : ''}.`)) return;
    try { await api.post(`/finance/debit-notes/${n.id}/issue`); toast.success(`${n.debit_note_number} issued`); setOpen(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not issue')); }
  };
  const doCancel = async () => {
    const n = cancelFor.note;
    if (n.status === 'issued' && !cancelFor.reason.trim()) return;
    try { await api.post(`/finance/debit-notes/${n.id}/cancel`, { reason: cancelFor.reason }); toast.success(`${n.debit_note_number} cancelled`); setCancelFor(null); setOpen(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not cancel')); }
  };
  const remove = async (n) => {
    if (!window.confirm(`Delete draft ${n.debit_note_number}?`)) return;
    try { await api.delete(`/finance/debit-notes/${n.id}`); toast.success('Deleted'); setOpen(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not delete')); }
  };

  const exportCsv = () => downloadCsv(`debit_notes_${today()}.csv`, [
    ['DN #', 'Date', 'Supplier', 'GSTIN', 'Against bill', 'Reason', 'Taxable', 'CGST', 'SGST', 'IGST', 'Total', 'Taken off bill', 'Status'],
    ...notes.map(n => [n.debit_note_number, fmtDate(n.debit_note_date), n.party_name, n.party_gstin, n.original_bill_number, REASONS[n.reason] || n.reason,
      n.taxable_value, n.cgst, n.sgst, n.igst, n.total_amount, n.bill_adjusted, n.status]),
  ]);

  const filtersOn = status || q || from !== fyParams.fyStart || to !== fyParams.fyEnd;
  const selBill = bills.find(b => String(b.id) === String(form?.original_bill_id));

  const Actions = ({ n }) => (
    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
      {n.status === 'draft' && <>
        <button style={mini('#dcfce7', '#15803d')} onClick={() => issue(n)}><Send size={11} /> Issue</button>
        <button style={mini('#f3f4f6', '#374151')} onClick={() => openEdit(n)}><Pencil size={11} /> Edit</button>
        <button style={mini('#fee2e2', '#b91c1c')} onClick={() => remove(n)}><Trash2 size={11} /></button>
      </>}
      {n.status === 'issued' && <button style={mini('#fee2e2', '#b91c1c')} onClick={() => setCancelFor({ note: n, reason: '' })}><Ban size={11} /> Cancel</button>}
    </div>
  );

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
        <p style={{ margin: 0, color: '#6b7280', fontSize: 13 }}>Purchase returns and supplier corrections. Issuing reduces what is owed and reverses the input GST.</p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button style={btn} onClick={load} title="Refresh"><RefreshCw size={13} /></button>
          <button style={btn} onClick={exportCsv} disabled={!notes.length}><Download size={13} /> CSV</button>
          <button style={btnPrimary} onClick={() => { setForm(blank()); setBills([]); }}><Plus size={14} /> New debit note</button>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10, marginBottom: 14 }}>
        <Kpi label="Issued" value={money(kpis?.issued_amount)} sub={`${kpis?.issued_count ?? 0} notes`} color="#15803d" onClick={() => setStatus('issued')} />
        <Kpi label="Draft" value={money(kpis?.draft_amount)} sub={`${kpis?.draft_count ?? 0} waiting to be issued`} color="#5b21b6" onClick={() => setStatus('draft')} />
        <Kpi label="Input GST reversed" value={money(kpis?.itc_reversed)} sub="on issued notes" color="#b45309" />
        <Kpi label="All notes" value={kpis?.total_count ?? 0} sub="excluding cancelled" color="#374151" onClick={() => setStatus('')} />
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
        {['', 'draft', 'issued', 'cancelled'].map(s => (
          <button key={s} onClick={() => setStatus(s)} style={{ ...btn, padding: '6px 12px', fontSize: 12, fontWeight: 600,
            borderColor: status === s ? 'var(--color-primary, #6B3FDB)' : '#e5e7eb', color: status === s ? 'var(--color-primary, #6B3FDB)' : '#6b7280', background: status === s ? '#f5f3ff' : '#fff' }}>
            {s ? s.charAt(0).toUpperCase() + s.slice(1) : 'All'}
          </button>
        ))}
        <div style={{ position: 'relative' }}>
          <Search size={13} style={{ position: 'absolute', left: 9, top: 10, color: '#9ca3af' }} />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Supplier or DN #" style={{ ...inp, width: 200, paddingLeft: 28 }} />
        </div>
        <input type="date" value={from} onChange={e => setFrom(e.target.value)} style={{ ...inp, width: 150 }} aria-label="From" />
        <span style={{ fontSize: 12, color: '#9ca3af' }}>to</span>
        <input type="date" value={to} onChange={e => setTo(e.target.value)} style={{ ...inp, width: 150 }} aria-label="To" />
        {filtersOn && <button style={btn} onClick={() => { setStatus(''); setQ(''); setFrom(fyParams.fyStart); setTo(fyParams.fyEnd); }}><X size={12} /> Reset</button>}
      </div>

      <div style={{ overflowX: 'auto', background: '#fff', border: '1px solid #eef0f4', borderRadius: 10 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr style={{ background: '#f9fafb' }}>
              {['DN #', 'Date', 'Supplier', 'Against bill', 'Reason', 'Taxable', 'GST', 'Total', 'Status', 'Actions'].map(h => (
                <th key={h} style={{ padding: '10px 12px', textAlign: ['Taxable', 'GST', 'Total'].includes(h) ? 'right' : 'left', fontWeight: 600, fontSize: 12, color: '#374151', borderBottom: '1px solid #e5e7eb', whiteSpace: 'nowrap' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading ? <tr><td colSpan={10} style={{ padding: 36, textAlign: 'center', color: '#9ca3af' }}>Loading…</td></tr>
              : error ? <tr><td colSpan={10} style={{ padding: 36, textAlign: 'center', color: '#dc2626' }}>{error} <button style={btn} onClick={load}>Retry</button></td></tr>
              : !notes.length ? <tr><td colSpan={10} style={{ padding: 36, textAlign: 'center', color: '#9ca3af' }}>{filtersOn ? 'No debit notes match these filters.' : 'No debit notes in this financial year.'}</td></tr>
              : notes.map(n => {
                const gst = Number(n.cgst || 0) + Number(n.sgst || 0) + Number(n.igst || 0);
                const c = { padding: '9px 12px', borderBottom: '1px solid #f3f4f6' };
                return (
                  <tr key={n.id} {...rowOpen(() => setOpen(n))}>
                    <td style={{ ...c, fontWeight: 700, color: 'var(--color-primary, #6B3FDB)', whiteSpace: 'nowrap' }}>{n.debit_note_number}</td>
                    <td style={{ ...c, whiteSpace: 'nowrap' }}>{fmtDate(n.debit_note_date)}</td>
                    <td style={c}>{n.party_name || '—'}</td>
                    <td style={c}>{n.original_bill_number || <span style={{ color: '#d1d5db' }}>—</span>}</td>
                    <td style={{ ...c, color: '#6b7280' }}>{REASONS[n.reason] || n.reason}</td>
                    <td style={{ ...c, textAlign: 'right' }}>{money(n.taxable_value)}</td>
                    <td style={{ ...c, textAlign: 'right' }}>{money(gst)}</td>
                    <td style={{ ...c, textAlign: 'right', fontWeight: 700 }}>{money(n.total_amount)}</td>
                    <td style={c}><span style={statusStyle(n.status)}>{statusLabel(n.status)}</span></td>
                    <td style={c}><Actions n={n} /></td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>

      {open && !form && !cancelFor && (
        <RecordDialog title={`Debit note ${open.debit_note_number}`} record={open} onClose={() => setOpen(null)}
          fields={[
            ['Status', statusLabel(open.status)], ['Date', fmtDate(open.debit_note_date)], ['Supplier', open.party_name], ['Supplier GSTIN', open.party_gstin],
            ['Against bill', open.original_bill_number], ['Reason', REASONS[open.reason] || open.reason], ['Taxable value', money(open.taxable_value)],
            ['CGST', Number(open.cgst) ? money(open.cgst) : null], ['SGST', Number(open.sgst) ? money(open.sgst) : null], ['IGST', Number(open.igst) ? money(open.igst) : null],
            ['Total', money(open.total_amount)], ['Input GST reversed', open.itc_reversal === false ? 'No' : 'Yes'],
            ['Taken off the bill', open.status === 'issued' ? money(open.bill_adjusted) : null],
            ['Credit against supplier', open.status === 'issued' && Number(open.total_amount) - Number(open.bill_adjusted || 0) > 0.005 ? money(Number(open.total_amount) - Number(open.bill_adjusted || 0)) : null],
            ['Ledger', open.journal_entry_id ? 'Posted' : 'Not posted (posts on issue)'], ['Notes', open.notes],
          ].filter(([, v]) => v != null && v !== '')}
          actions={<Actions n={open} />} />
      )}

      {cancelFor && (
        <Modal title={`Cancel ${cancelFor.note.debit_note_number}`} onClose={() => setCancelFor(null)}>
          <p style={{ fontSize: 13, color: '#4b5563', marginTop: 0 }}>
            {cancelFor.note.status === 'issued'
              ? `This posts a reversal of its journal${Number(cancelFor.note.bill_adjusted) > 0 ? ` and puts ${money(cancelFor.note.bill_adjusted)} back on ${cancelFor.note.original_bill_number}` : ''}.`
              : 'The draft is closed; nothing was posted.'}
          </p>
          <label style={{ fontSize: 12, fontWeight: 500 }}>Reason {cancelFor.note.status === 'issued' ? '*' : ''}
            <textarea rows={3} value={cancelFor.reason} onChange={e => setCancelFor(c => ({ ...c, reason: e.target.value }))} style={{ ...inp, marginTop: 4 }} />
          </label>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 14 }}>
            <button style={btn} onClick={() => setCancelFor(null)}>Keep it</button>
            <button style={{ ...btnPrimary, background: '#dc2626' }} disabled={cancelFor.note.status === 'issued' && !cancelFor.reason.trim()} onClick={doCancel}>Cancel debit note</button>
          </div>
        </Modal>
      )}

      {form && (
        <Modal title={form.id ? 'Edit debit note' : 'New debit note'} onClose={() => setForm(null)} wide>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
            <F label="Supplier *">
              <select value={form.party_id} style={inp} onChange={e => {
                const s = suppliers.find(x => String(x.id) === e.target.value);
                setForm(f => ({ ...f, party_id: e.target.value, original_bill_id: '', party_gstin: s?.gstin || '' }));
                loadBills(e.target.value);
              }}>
                <option value="">— Select supplier —</option>
                {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </F>
            <F label="Against bill">
              <select value={form.original_bill_id} style={inp} disabled={!form.party_id} onChange={e => {
                const b = bills.find(x => String(x.id) === e.target.value);
                setForm(f => ({ ...f, original_bill_id: e.target.value, gst_type: b ? (Number(b.igst) > 0 ? 'inter' : 'intra') : f.gst_type }));
              }}>
                <option value="">{form.party_id ? (bills.length ? '— Not against a bill —' : 'No approved bills for this supplier') : 'Select the supplier first'}</option>
                {bills.map(b => <option key={b.id} value={b.id}>{b.bill_number} · {fmtDate(b.bill_date)} · {money(b.total_amount)} (balance {money(b.balance)})</option>)}
              </select>
            </F>
            <F label="Date *"><input type="date" max={today()} value={form.debit_note_date} onChange={e => setForm(f => ({ ...f, debit_note_date: e.target.value }))} style={inp} /></F>
            <F label="Reason *">
              <select value={form.reason} onChange={e => setForm(f => ({ ...f, reason: e.target.value }))} style={inp}>
                {Object.entries(REASONS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </F>
            <F label="Taxable value (₹) *"><input type="number" min="0" step="0.01" value={form.taxable_value} onChange={e => setForm(f => ({ ...f, taxable_value: e.target.value }))} style={inp} /></F>
            <F label="GST rate">
              <select value={form.gst_rate} onChange={e => setForm(f => ({ ...f, gst_rate: Number(e.target.value) }))} style={inp}>
                {[...new Set([...GST_RATES, Number(form.gst_rate) || 0])].map(r => <option key={r} value={r}>{r}%</option>)}
              </select>
            </F>
            <F label="GST type">
              <select value={form.gst_type} onChange={e => setForm(f => ({ ...f, gst_type: e.target.value }))} style={inp}>
                <option value="intra">Intra-state — CGST + SGST</option><option value="inter">Inter-state — IGST</option>
              </select>
            </F>
            <F label="Supplier GSTIN"><input value={form.party_gstin} onChange={e => setForm(f => ({ ...f, party_gstin: e.target.value.toUpperCase() }))} style={inp} placeholder="From the supplier master" /></F>
          </div>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, marginTop: 12 }}>
            <input type="checkbox" checked={form.itc_reversal} onChange={e => setForm(f => ({ ...f, itc_reversal: e.target.checked }))} />
            Reverse the input tax credit (GSTR-3B 4(B)) — untick only if the credit was never claimed
          </label>
          <F label="Notes"><textarea rows={2} value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} style={inp} /></F>
          <div style={{ background: '#f9fafb', borderRadius: 8, padding: '10px 14px', marginTop: 12, fontSize: 13, display: 'flex', gap: 18, flexWrap: 'wrap' }}>
            <span>Taxable <strong>{money(calc.t)}</strong></span>
            {form.gst_type === 'intra' ? <><span>CGST <strong>{money(calc.cgst)}</strong></span><span>SGST <strong>{money(calc.sgst)}</strong></span></> : <span>IGST <strong>{money(calc.igst)}</strong></span>}
            <span>Total <strong>{money(calc.total)}</strong></span>
            {selBill && calc.total > Number(selBill.balance) + 0.005 && (
              <span style={{ color: '#b45309' }}>More than {selBill.bill_number}'s balance ({money(selBill.balance)}) — the rest becomes a credit against the supplier.</span>
            )}
          </div>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 16 }}>
            <button style={btn} onClick={() => setForm(null)}>Cancel</button>
            <button style={{ ...btnPrimary, opacity: saving ? 0.6 : 1 }} disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save draft'}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function Kpi({ label, value, sub, color, onClick }) {
  return (
    <button type="button" onClick={onClick} disabled={!onClick}
      style={{ background: '#fff', border: '1px solid #eef0f4', borderRadius: 10, padding: '12px 14px', textAlign: 'left', cursor: onClick ? 'pointer' : 'default', font: 'inherit' }}>
      <div style={{ fontSize: 11, fontWeight: 600, color: '#6b7280', textTransform: 'uppercase', letterSpacing: '.04em' }}>{label}</div>
      <div style={{ fontSize: 19, fontWeight: 800, color, marginTop: 4 }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 2 }}>{sub}</div>}
    </button>
  );
}

function F({ label, children }) {
  return <label style={{ display: 'block', fontSize: 12, fontWeight: 500, color: '#374151', marginTop: 4 }}>{label}<div style={{ marginTop: 4 }}>{children}</div></label>;
}

function Modal({ title, onClose, children, wide }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div role="dialog" aria-label={title} onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}>
      <div style={{ background: '#fff', borderRadius: 12, padding: 22, width: wide ? 760 : 460, maxWidth: '100%', maxHeight: 'calc(100vh - 32px)', overflowY: 'auto', boxShadow: '0 24px 64px rgba(0,0,0,.18)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <h3 style={{ margin: 0, fontSize: 16 }}>{title}</h3>
          <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#6b7280' }}><X size={18} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}
