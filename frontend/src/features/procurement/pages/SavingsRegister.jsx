import { useState, useEffect, useCallback } from 'react';
import { PiggyBank, Plus, RefreshCw } from 'lucide-react';
import api from '@/services/api/client';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import { PageHero, PageShell, RecordDialog, rowOpen, Stat } from '@/components/pulse-ui';
import { useToast } from '@/context/ToastContext';
import ListFilters, { useListFilters } from '../components/ListFilters';

/**
 * Procurement → Savings Register.
 *
 * Built 30 Nov 26 over the existing savings API (savingsRegister.service.js),
 * which had no screen. An initiative moves identified → negotiated →
 * contracted → realised; realised amounts are posted per period once it is
 * contracted; marking it realised needs finance sign-off from someone other
 * than the person who raised it.
 */
const fmtD = d => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—';
const inr = n => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const LEVERS = {
  negotiated_price: 'Negotiated price', volume_consolidation: 'Volume consolidation', spec_change: 'Specification change',
  payment_terms: 'Better payment terms', tco_award: 'Award on total cost', demand_reduction: 'Demand reduction',
  vendor_switch: 'Vendor switch', contract_renegotiation: 'Contract renegotiation', other: 'Other',
};
const BASES = { quoted: 'Quoted', observed: 'Observed (past orders)', estimated: 'Estimated', assumed: 'Assumed' };
const STAGE = {
  identified: { label: 'Identified', bg: '#f3f4f6', color: '#374151' },
  negotiated: { label: 'Negotiated', bg: '#ede9fe', color: '#5b21b6' },
  contracted: { label: 'Contracted', bg: '#dbeafe', color: '#1d4ed8' },
  realised:   { label: 'Realised',   bg: '#dcfce7', color: '#15803d' },
  rejected:   { label: 'Rejected',   bg: '#fee2e2', color: '#b91c1c' },
  lapsed:     { label: 'Lapsed',     bg: '#fef3c7', color: '#92400e' },
};
const NEXT = {
  identified: ['negotiated', 'rejected', 'lapsed'],
  negotiated: ['contracted', 'identified', 'rejected', 'lapsed'],
  contracted: ['realised', 'negotiated', 'rejected', 'lapsed'],
  realised:   ['lapsed'],
};
const chip = s => STAGE[s] || { label: s, bg: '#f3f4f6', color: '#6b7280' };
const blank = () => ({ title: '', description: '', lever: 'negotiated_price', vendor_id: '', item_id: '', baseline_unit_price: '', target_unit_price: '', baseline_annual_qty: '', baseline_basis: 'quoted', baseline_note: '', effective_from: '', effective_to: '' });

export default function SavingsRegister() {
  const { readOnly } = usePageAccess();
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [pipe, setPipe] = useState(null);
  const [vendors, setVendors] = useState([]);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(null);
  const [creating, setCreating] = useState(false);   // true = new, or the id being edited
  const [form, setForm] = useState(blank());
  const [real, setReal] = useState(null);   // realisation form for an initiative
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const [a, b] = await Promise.allSettled([api.get('/procurement/savings'), api.get('/procurement/savings/pipeline')]);
    setRows(a.status === 'fulfilled' && Array.isArray(a.value.data) ? a.value.data : (a.value?.data?.initiatives || []));
    setPipe(b.status === 'fulfilled' ? b.value.data?.pipeline : null);
    setLoading(false);
  }, []);
  useEffect(() => {
    load();
    api.get('/procurement/vendors').then(r => setVendors(Array.isArray(r.data) ? r.data : (r.data?.vendors || []))).catch(() => {});
    api.get('/inventory/items').then(r => setItems(Array.isArray(r.data) ? r.data : (r.data?.items || []))).catch(() => {});
  }, [load]);

  const openRow = async (r) => {
    try { const { data } = await api.get(`/procurement/savings/${r.id}`); setOpen({ ...r, ...data }); } catch { setOpen(r); }
  };

  const estimate = (Number(form.baseline_unit_price) - Number(form.target_unit_price)) * Number(form.baseline_annual_qty);

  const editing = typeof creating === 'number';
  const create = async () => {
    if (!form.title.trim()) return toast.error('Give the initiative a title');
    setBusy(true);
    try {
      const body = Object.fromEntries(Object.entries(form).map(([k, v]) => [k, v === '' ? null : v]));
      if (editing) await api.put(`/procurement/savings/${creating}`, body);
      else await api.post('/procurement/savings', body);
      toast.success(editing ? 'Initiative updated' : 'Savings initiative added'); setCreating(false); setOpen(null); load();
    } catch (e) { toast.error(e.response?.data?.error || (editing ? 'Could not save the changes' : 'Could not add the initiative')); }
    finally { setBusy(false); }
  };
  const startEdit = (r) => {
    const d = v => (v ? String(v).slice(0, 10) : '');
    setForm({ ...blank(), ...Object.fromEntries(Object.keys(blank()).map(k => [k, r[k] ?? ''])), effective_from: d(r.effective_from), effective_to: d(r.effective_to) });
    setCreating(r.id);
  };
  const f = useListFilters(rows, {
    search: r => [r.initiative_number, r.title, r.vendor_name, r.item_name],
    selects: [
      { key: 'stage', label: 'Stage', get: r => r.stage, labelOf: v => chip(v).label },
      { key: 'lever', label: 'Lever', get: r => r.lever, labelOf: v => LEVERS[v] || v },
      { key: 'vendor', label: 'Vendor', get: r => r.vendor_name },
    ],
    date: r => r.created_at,
  });

  const move = async (r, stage) => {
    const note = window.prompt(`Note for moving ${r.initiative_number || r.title} to ${chip(stage).label} (optional)`);
    if (note === null) return;
    try {
      await api.patch(`/procurement/savings/${r.id}/stage`, { stage, note, finance_approval: stage === 'realised' });
      toast.success(`Moved to ${chip(stage).label}`); setOpen(null); load();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not change the stage'); }
  };

  const postReal = async () => {
    if (!(Number(real.amount) > 0)) return toast.error('Enter the saving realised');
    if (!real.period_start || !real.period_end) return toast.error('Enter the period');
    setBusy(true);
    try {
      await api.post(`/procurement/savings/${real.id}/realisation`, { amount: Number(real.amount), period_start: real.period_start, period_end: real.period_end, evidence_ref: real.evidence_ref || null, note: real.note || null });
      toast.success('Realised saving recorded'); setReal(null); setOpen(null); load();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not record it'); }
    finally { setBusy(false); }
  };

  const TH = { textAlign: 'left', padding: '10px 12px', fontSize: 12, color: '#6b7280', fontWeight: 600, borderBottom: '1px solid #f0f0f4' };
  const TD = { padding: '10px 12px', fontSize: 13, borderBottom: '1px solid #f9f9fb' };
  const inp = { width: '100%', padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' };
  const lbl = { display: 'block', fontSize: 12, color: '#6b7280', marginTop: 10 };
  const stageValue = s => pipe?.by_stage?.[s]?.pipeline_value ?? 0;

  return (
    <PageShell dock={
      <PageHero icon={PiggyBank} eyebrow="Procurement" title="Savings Register"
        subtitle="Track each saving from idea to money banked — finance signs off what is counted as realised"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={load}><RefreshCw size={14} /></button>
          {!readOnly && <button className="plh-cta" onClick={() => { setForm(blank()); setCreating(true); }}><Plus size={14} /> New Initiative</button>}
        </>} />
    }>
      {readOnly && <ReadOnlyBanner />}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
        <Stat icon={PiggyBank} label="Open pipeline (annual)" value={inr(pipe?.open_value)} />
        <Stat icon={PiggyBank} label="Negotiated" value={inr(stageValue('negotiated'))} />
        <Stat icon={PiggyBank} label="Contracted" value={inr(stageValue('contracted'))} />
        <Stat icon={PiggyBank} label="Realised" value={inr(rows.reduce((a, r) => a + Number(r.realised_amount || 0), 0))} />
      </div>
      <ListFilters f={f} placeholder="Search number, title, vendor…" />
      <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Number', 'Initiative', 'Lever', 'Vendor', 'Est. annual saving', 'Realised', 'Stage'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
          <tbody>
            {loading && <tr><td colSpan={7} style={{ ...TD, color: '#9ca3af' }}>Loading…</td></tr>}
            {!loading && !f.rows.length && <tr><td colSpan={7} style={{ ...TD, color: '#9ca3af', textAlign: 'center', padding: 32 }}>{rows.length ? 'No initiative matches the filters.' : 'No savings initiatives yet.'}</td></tr>}
            {f.rows.map(r => (
              <tr key={r.id} {...rowOpen(() => openRow(r))}>
                <td style={{ ...TD, fontFamily: 'monospace' }}>{r.initiative_number}</td>
                <td style={TD}>{r.title}</td>
                <td style={TD}>{LEVERS[r.lever] || r.lever || '—'}</td>
                <td style={TD}>{r.vendor_name || '—'}</td>
                <td style={{ ...TD, fontWeight: 600 }}>{inr(r.estimated_annual_saving)}</td>
                <td style={TD}>{inr(r.realised_amount)}</td>
                <td style={TD}><span style={{ padding: '2px 10px', borderRadius: 12, fontSize: 12, fontWeight: 600, background: chip(r.stage).bg, color: chip(r.stage).color }}>{chip(r.stage).label}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {open && (
        <RecordDialog title={open.title} subtitle={open.initiative_number} badge={chip(open.stage).label} onClose={() => setOpen(null)}
          fields={[
            ['Lever', LEVERS[open.lever] || open.lever], ['Vendor', open.vendor_name || '—'],
            ['Baseline unit price', open.baseline_unit_price != null ? inr(open.baseline_unit_price) : '—'],
            ['Target unit price', open.target_unit_price != null ? inr(open.target_unit_price) : '—'],
            ['Annual quantity', open.baseline_annual_qty ?? '—'], ['Baseline basis', BASES[open.baseline_basis] || open.baseline_basis || '—'],
            ['Estimated annual saving', inr(open.estimated_annual_saving)], ['Realised so far', inr(open.realised_amount)],
            ['Effective', `${fmtD(open.effective_from)} → ${fmtD(open.effective_to)}`], ['Description', open.description || '—'],
          ]}
          actions={readOnly ? null : (
            <>
              {['identified', 'negotiated', 'contracted'].includes(open.stage) && (
                <button className="pulse-btn-secondary" onClick={() => startEdit(open)}>Edit details</button>
              )}
              {['contracted', 'realised'].includes(open.stage) && (
                <button className="pulse-btn-secondary" onClick={() => setReal({ id: open.id, amount: '', period_start: '', period_end: '', evidence_ref: '', note: '' })}>Record realised saving</button>
              )}
              {(NEXT[open.stage] || []).map(s => (
                <button key={s} className={s === NEXT[open.stage][0] ? 'pulse-btn-primary' : 'pulse-btn-secondary'} onClick={() => move(open, s)}>
                  {s === 'realised' ? 'Mark realised (finance sign-off)' : `→ ${chip(s).label}`}
                </button>
              ))}
            </>
          )}>
          {Array.isArray(open.events) && open.events.length > 0 && (
            <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 8 }}>
              <thead><tr>{['When', 'Event', 'Amount', 'Note'].map(h => <th key={h} style={TH}>{h}</th>)}</tr></thead>
              <tbody>{open.events.map(e => (
                <tr key={e.id}><td style={TD}>{fmtD(e.created_at)}</td><td style={TD}>{String(e.event_type || '').replace(/_/g, ' ')}{e.to_stage ? ` → ${e.to_stage}` : ''}</td><td style={TD}>{e.amount != null ? inr(e.amount) : '—'}</td><td style={TD}>{e.note || '—'}</td></tr>
              ))}</tbody>
            </table>
          )}
        </RecordDialog>
      )}

      {real && (
        <RecordDialog title="Record realised saving" onClose={() => setReal(null)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setReal(null)}>Cancel</button><button className="pulse-btn-primary" disabled={busy} onClick={postReal}>Save</button></>}>
          <label style={lbl}>Saving realised (₹) *<input type="number" min="0" style={inp} value={real.amount} onChange={e => setReal(r => ({ ...r, amount: e.target.value }))} /></label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <label style={lbl}>Period from *<input type="date" style={inp} value={real.period_start} onChange={e => setReal(r => ({ ...r, period_start: e.target.value }))} /></label>
            <label style={lbl}>Period to *<input type="date" style={inp} value={real.period_end} onChange={e => setReal(r => ({ ...r, period_end: e.target.value }))} /></label>
          </div>
          <label style={lbl}>Evidence (PO / invoice number)<input style={inp} value={real.evidence_ref} onChange={e => setReal(r => ({ ...r, evidence_ref: e.target.value }))} /></label>
          <label style={lbl}>Note<input style={inp} value={real.note} onChange={e => setReal(r => ({ ...r, note: e.target.value }))} /></label>
        </RecordDialog>
      )}

      {creating && (
        <RecordDialog title={editing ? 'Edit Savings Initiative' : 'New Savings Initiative'} width={700} onClose={() => setCreating(false)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setCreating(false)}>Cancel</button><button className="pulse-btn-primary" disabled={busy} onClick={create}>{busy ? 'Saving…' : editing ? 'Save changes' : 'Add Initiative'}</button></>}>
          <label style={lbl}>Title *<input style={inp} value={form.title} onChange={e => setForm(f => ({ ...f, title: e.target.value }))} /></label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <label style={lbl}>Lever<select style={inp} value={form.lever} onChange={e => setForm(f => ({ ...f, lever: e.target.value }))}>{Object.entries(LEVERS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <label style={lbl}>Vendor<select style={inp} value={form.vendor_id} onChange={e => setForm(f => ({ ...f, vendor_id: e.target.value }))}><option value="">—</option>{vendors.map(v => <option key={v.id} value={v.id}>{v.vendor_name}</option>)}</select></label>
            <label style={lbl}>Item<select style={inp} value={form.item_id} onChange={e => setForm(f => ({ ...f, item_id: e.target.value }))}><option value="">—</option>{items.map(i => <option key={i.id} value={i.id}>{i.item_code} — {i.item_name}</option>)}</select></label>
            <label style={lbl}>Baseline basis<select style={inp} value={form.baseline_basis} onChange={e => setForm(f => ({ ...f, baseline_basis: e.target.value }))}>{Object.entries(BASES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <label style={lbl}>Baseline unit price (₹)<input type="number" min="0" style={inp} value={form.baseline_unit_price} onChange={e => setForm(f => ({ ...f, baseline_unit_price: e.target.value }))} /></label>
            <label style={lbl}>Target unit price (₹)<input type="number" min="0" style={inp} value={form.target_unit_price} onChange={e => setForm(f => ({ ...f, target_unit_price: e.target.value }))} /></label>
            <label style={lbl}>Annual quantity<input type="number" min="0" style={inp} value={form.baseline_annual_qty} onChange={e => setForm(f => ({ ...f, baseline_annual_qty: e.target.value }))} /></label>
            <div style={{ ...lbl, alignSelf: 'end' }}>Estimated annual saving<div style={{ fontSize: 18, fontWeight: 700, color: '#111' }}>{Number.isFinite(estimate) && estimate > 0 ? inr(estimate) : '—'}</div></div>
            <label style={lbl}>Effective from<input type="date" style={inp} value={form.effective_from} onChange={e => setForm(f => ({ ...f, effective_from: e.target.value }))} /></label>
            <label style={lbl}>Effective to<input type="date" style={inp} value={form.effective_to} onChange={e => setForm(f => ({ ...f, effective_to: e.target.value }))} /></label>
          </div>
          <label style={lbl}>Baseline note<input style={inp} value={form.baseline_note} onChange={e => setForm(f => ({ ...f, baseline_note: e.target.value }))} /></label>
          <label style={lbl}>Description<textarea rows={2} style={inp} value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} /></label>
        </RecordDialog>
      )}
    </PageShell>
  );
}
