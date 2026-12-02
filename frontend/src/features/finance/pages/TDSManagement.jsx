// Finance → Tax & Compliance → TDS (rebuilt 1 Dec 26).
//
// Fixed: ₹ showed as "?" (mojibake); Quarterly Filing crashed on open (read
// quarterly.* while it was null) and its section table read field names the
// API never sent (all ₹0); "Generate 24Q/26Q Data" and Form 16A "Download"
// only set a notice; the certificate preview hard-coded another company's
// name; amounts recorded were whatever the browser computed (₹0 if Compute was
// skipped); deductees could not be edited or removed; "Party ID" was a free
// integer that could never match a party; no filters anywhere.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, RefreshCw, FileSpreadsheet, Printer, Pencil, Trash2, Landmark, Search, Users, ListChecks, FileText, BadgeCheck, ShoppingCart, AlertCircle, RotateCcw } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { useAuth } from '@/context/AuthContext';
import FYSelector from '@/components/core/FYSelector';
import { RecordDialog, rowOpen } from '@/components/pulse-ui';
import {
  inr, fmtDate, errText, useTaxFY, QUARTERS, currentQuarter, SubTabs, Kpi, Card, Badge, Note, FormDialog, Field,
  downloadCsv, printHtml, escapeHtml, sumBy, localDate,
} from '../components/tax/taxUi';

const SOURCE_LABEL = { manual: 'Entered here', bill: 'Supplier bill', salary: 'Salary (payroll)' };
const BASIS_LABEL = { pan: 'rate with PAN', no_pan: 'no PAN — s.206AA', ldc: 'lower-deduction certificate' };
const day = (v) => (v ? String(v).slice(0, 10) : '');

function usePerms() {
  const { hasPermission, role } = useAuth();
  return (a) => role === 'super_admin' || role === 'admin' || (typeof hasPermission === 'function' ? hasPermission('finance', a) : true);
}

// ── Deductee dialog ───────────────────────────────────────────────────────────
function DeducteeDialog({ initial, sections, vendors, onClose, onSaved }) {
  const toast = useToast();
  const editing = !!initial?.id;
  const [f, setF] = useState(() => Object.assign({
    party_name: '', pan: '', deductee_type: 'company', section: '194J',
    threshold_limit: '', rate_with_pan: '', rate_without_pan: '',
    lower_deduction_cert_number: '', lower_deduction_rate: '', lower_deduction_valid_from: '', lower_deduction_valid_to: '',
    ...Object.fromEntries(Object.entries(initial || {}).map(([k, v]) => [k, v ?? ''])),
  }, {
    vendor_id: initial?.vendor_id ? String(initial.vendor_id) : '',
    lower_deduction_valid_from: day(initial?.lower_deduction_valid_from), lower_deduction_valid_to: day(initial?.lower_deduction_valid_to),
  }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const pickSection = (sec) => {
    const m = sections[sec] || {};
    setF(p => ({ ...p, section: sec,
      threshold_limit: editing && p.threshold_limit !== '' ? p.threshold_limit : String(m.threshold ?? ''),
      rate_with_pan: editing && p.rate_with_pan !== '' ? p.rate_with_pan : String(m.rate_with_pan ?? ''),
      rate_without_pan: editing && p.rate_without_pan !== '' ? p.rate_without_pan : String(m.rate_without_pan ?? '') }));
  };
  useEffect(() => { if (!editing && f.threshold_limit === '' && sections[f.section]) pickSection(f.section); }, [sections]); // eslint-disable-line react-hooks/exhaustive-deps
  const pickVendor = (id) => {
    const v = vendors.find(x => String(x.id) === String(id));
    setF(p => ({ ...p, vendor_id: id, party_name: v && !p.party_name ? v.name : p.party_name }));
  };
  const save = async () => {
    setBusy(true); setErr('');
    try {
      const body = { ...f, vendor_id: f.vendor_id || null };
      if (editing) await api.put(`/tds/deductees/${initial.id}`, body); else await api.post('/tds/deductees', body);
      toast.success(editing ? 'Deductee updated' : 'Deductee added'); onSaved();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  const m = sections[f.section];
  return (
    <FormDialog title={editing ? `Edit ${initial.party_name}` : 'Add deductee'} subtitle="A supplier or payee you deduct TDS from" onClose={onClose} onSubmit={save} busy={busy} error={err}>
      <div className="tax-form">
        <Field label="Supplier (vendor master)" hint="Links bills from this supplier to this deductee">
          <select className="tax-select" value={f.vendor_id} onChange={e => pickVendor(e.target.value)}>
            <option value="">— Not a vendor —</option>
            {vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </Field>
        <Field label="Deductee name"><input className="tax-input" required value={f.party_name} onChange={e => set('party_name', e.target.value)} /></Field>
        <Field label="PAN" hint={editing && String(f.pan || '').includes('*') ? 'Leave as is to keep the PAN on file' : 'Without a valid PAN the rate rises to at least 20%'}>
          <input className="tax-input tax-mono" maxLength={10} value={f.pan || ''} onChange={e => set('pan', e.target.value.toUpperCase())} placeholder="AAAAA9999A" />
        </Field>
        <Field label="Deductee type">
          <select className="tax-select" value={f.deductee_type} onChange={e => set('deductee_type', e.target.value)}>
            <option value="company">Company</option><option value="firm">Firm / LLP</option><option value="individual">Individual</option><option value="huf">HUF</option>
          </select>
        </Field>
        <Field label="Section" span hint={m?.note}>
          <select className="tax-select" value={f.section} onChange={e => pickSection(e.target.value)}>
            {Object.entries(sections).map(([k, v]) => <option key={k} value={k}>{k} — {v.description}</option>)}
            {f.section && !sections[f.section] && <option value={f.section}>{f.section}</option>}
          </select>
        </Field>
        <Field label="Yearly threshold (₹)"><input className="tax-input" type="number" min="0" step="1" value={f.threshold_limit} onChange={e => set('threshold_limit', e.target.value)} /></Field>
        <Field label="Rate with PAN (%)"><input className="tax-input" type="number" min="0" max="100" step="0.01" value={f.rate_with_pan} onChange={e => set('rate_with_pan', e.target.value)} /></Field>
        <Field label="Rate without PAN (%)"><input className="tax-input" type="number" min="0" max="100" step="0.01" value={f.rate_without_pan} onChange={e => set('rate_without_pan', e.target.value)} /></Field>
        <div className="tax-section-title">Lower / nil deduction certificate (section 197) — optional</div>
        <Field label="Certificate number"><input className="tax-input" value={f.lower_deduction_cert_number || ''} onChange={e => set('lower_deduction_cert_number', e.target.value.toUpperCase())} /></Field>
        <Field label="Certificate rate (%)"><input className="tax-input" type="number" min="0" max="100" step="0.01" value={f.lower_deduction_rate ?? ''} onChange={e => set('lower_deduction_rate', e.target.value)} /></Field>
        <Field label="Valid from"><input className="tax-input" type="date" value={f.lower_deduction_valid_from} onChange={e => set('lower_deduction_valid_from', e.target.value)} /></Field>
        <Field label="Valid to"><input className="tax-input" type="date" value={f.lower_deduction_valid_to} onChange={e => set('lower_deduction_valid_to', e.target.value)} /></Field>
      </div>
    </FormDialog>
  );
}

// ── Record / edit a deduction ─────────────────────────────────────────────────
function TxnDialog({ initial, deductees, onClose, onSaved }) {
  const toast = useToast();
  const editing = !!initial?.id;
  const [f, setF] = useState({ deductee_id: initial?.deductee_id ? String(initial.deductee_id) : '', payment_amount: initial?.payment_amount ?? '', payment_date: day(initial?.payment_date) || localDate() });
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!f.deductee_id || !(Number(f.payment_amount) > 0) || !f.payment_date) { setPreview(null); return undefined; }
    const t = setTimeout(() => {
      api.post('/tds/compute', f).then(r => { setPreview(r.data); setErr(''); }).catch(e => { setPreview(null); setErr(errText(e)); });
    }, 300);
    return () => clearTimeout(t);
  }, [f.deductee_id, f.payment_amount, f.payment_date]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    setBusy(true); setErr('');
    try {
      if (editing) await api.put(`/tds/transactions/${initial.id}`, f); else await api.post('/tds/transactions', f);
      toast.success(editing ? 'Deduction updated' : 'Deduction recorded'); onSaved();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <FormDialog title={editing ? 'Edit deduction' : 'Record TDS deducted'} subtitle="TDS is worked out from the deductee's section, threshold, PAN and certificate" onClose={onClose} onSubmit={save} busy={busy} error={err} submitLabel={editing ? 'Save' : 'Record'} width={560}>
      <div className="tax-form">
        <Field label="Deductee" span>
          <select className="tax-select" required value={f.deductee_id} onChange={e => setF(p => ({ ...p, deductee_id: e.target.value }))}>
            <option value="">Choose…</option>
            {deductees.filter(d => d.is_active || String(d.id) === f.deductee_id).map(d => <option key={d.id} value={d.id}>{d.party_name} · {d.section}</option>)}
          </select>
        </Field>
        <Field label="Amount paid / credited (₹, before GST)"><input className="tax-input" type="number" min="0.01" step="0.01" required value={f.payment_amount} onChange={e => setF(p => ({ ...p, payment_amount: e.target.value }))} /></Field>
        <Field label="Payment / credit date"><input className="tax-input" type="date" required max={localDate()} value={f.payment_date} onChange={e => setF(p => ({ ...p, payment_date: e.target.value }))} /></Field>
      </div>
      {preview && (
        <div style={{ marginTop: 14 }}>
          <table className="tax-table">
            <tbody>
              <tr><td>Paid this year before this</td><td className="num">{inr(preview.cumulative_this_fy)}</td></tr>
              <tr><td>Threshold</td><td className="num">{inr(preview.threshold_limit)}</td></tr>
              <tr><td>Taxable part</td><td className="num">{inr(preview.taxable_base)}</td></tr>
              <tr><td>Rate ({BASIS_LABEL[preview.rate_basis] || preview.rate_basis})</td><td className="num">{preview.tds_rate}%</td></tr>
              <tr><td><b>TDS to deduct</b></td><td className="num"><b>{inr(preview.total_tds)}</b></td></tr>
              <tr><td>Net payable to the party</td><td className="num">{inr(preview.net_payment)}</td></tr>
            </tbody>
          </table>
          <div className="tax-note n-info" style={{ marginTop: 10 }}>{preview.breakdown_note}</div>
        </div>
      )}
    </FormDialog>
  );
}

function DepositDialog({ txns, onClose, onSaved }) {
  const toast = useToast();
  const [f, setF] = useState({ challan_number: '', bsr_code: '', challan_date: localDate() });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    setBusy(true); setErr('');
    let ok = 0;
    try {
      for (const t of txns) { await api.post(`/tds/transactions/${t.id}/mark-deposited`, f); ok++; }
      toast.success(`${ok} deduction(s) marked deposited`); onSaved();
    } catch (e) { setErr(`${ok ? `${ok} saved, then: ` : ''}${errText(e)}`); if (ok) onSaved(true); } finally { setBusy(false); }
  };
  return (
    <FormDialog title="Mark deposited" subtitle={`${txns.length} deduction(s) · ${inr(sumBy(txns, 'total_tds'))} — enter the challan (ITNS 281) details`} onClose={onClose} onSubmit={save} busy={busy} error={err} submitLabel="Mark deposited" width={500}>
      <div className="tax-form">
        <Field label="Challan serial number" span><input className="tax-input" required value={f.challan_number} onChange={e => setF(p => ({ ...p, challan_number: e.target.value }))} /></Field>
        <Field label="BSR code" hint="7 digits"><input className="tax-input tax-mono" required maxLength={7} pattern="[0-9]{7}" value={f.bsr_code} onChange={e => setF(p => ({ ...p, bsr_code: e.target.value.replace(/\D/g, '') }))} /></Field>
        <Field label="Deposit date"><input className="tax-input" type="date" required max={localDate()} value={f.challan_date} onChange={e => setF(p => ({ ...p, challan_date: e.target.value }))} /></Field>
      </div>
    </FormDialog>
  );
}

// ── Transactions tab ──────────────────────────────────────────────────────────
function TransactionsTab({ fy, deductees, sections, can, reloadDeductees }) {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [flt, setFlt] = useState({ quarter: '', section: '', deposited: '', source: '', q: '' });
  const [dlg, setDlg] = useState(null);
  const [sel, setSel] = useState([]);
  const [open, setOpen] = useState(null);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = { financial_year: fy.long };
      Object.entries(flt).forEach(([k, v]) => { if (v) params[k] = v; });
      const r = await api.get('/tds/transactions', { params });
      setRows(Array.isArray(r.data) ? r.data : []); setSel([]);
    } catch (e) { toast.error(errText(e, 'Could not load TDS entries')); }
    finally { setLoading(false); }
  }, [fy.long, flt.quarter, flt.section, flt.deposited, flt.source, flt.q]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const t = setTimeout(load, flt.q ? 300 : 0); return () => clearTimeout(t); }, [load]); // eslint-disable-line react-hooks/exhaustive-deps
  const pendingRows = rows.filter(r => !r.deposited);
  const toggle = (id) => setSel(s => (s.includes(id) ? s.filter(x => x !== id) : [...s, id]));
  const remove = async (t) => {
    if (!window.confirm(`Delete the ₹${Number(t.total_tds).toLocaleString('en-IN')} deduction for ${t.party_name}?`)) return;
    try { await api.delete(`/tds/transactions/${t.id}`); toast.success('Deleted'); load(); } catch (e) { toast.error(errText(e)); }
  };
  const done = () => { setDlg(null); load(); reloadDeductees(); };
  const allSections = [...new Set([...Object.keys(sections), ...rows.map(r => r.section)])].sort();
  return (
    <>
      <div className="tax-kpis">
        <Kpi label="TDS deducted" value={inr(sumBy(rows, 'total_tds'))} sub={`${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}`} />
        <Kpi label="Deposited" value={inr(sumBy(rows.filter(r => r.deposited), 'total_tds'))} tone="success" onClick={() => setFlt(f => ({ ...f, deposited: 'true' }))} />
        <Kpi label="Still to deposit" value={inr(sumBy(pendingRows, 'total_tds'))} tone={pendingRows.length ? 'danger' : 'success'} sub={pendingRows.length ? `${pendingRows.length} entr${pendingRows.length === 1 ? 'y' : 'ies'} — due by the 7th of next month` : 'nothing pending'} onClick={() => setFlt(f => ({ ...f, deposited: 'false' }))} />
        <Kpi label="Payments covered" value={inr(sumBy(rows, 'payment_amount'))} />
      </div>
      <div className="tax-toolbar">
        <select className="tax-select" value={flt.quarter} onChange={e => setFlt(f => ({ ...f, quarter: e.target.value }))} aria-label="Quarter"><option value="">All quarters</option>{QUARTERS.map(q => <option key={q.v} value={q.v}>{q.l}</option>)}</select>
        <select className="tax-select" value={flt.section} onChange={e => setFlt(f => ({ ...f, section: e.target.value }))} aria-label="Section"><option value="">All sections</option><option value="192">192 — Salary</option>{allSections.filter(s => s !== '192').map(s => <option key={s} value={s}>{s}</option>)}</select>
        <select className="tax-select" value={flt.deposited} onChange={e => setFlt(f => ({ ...f, deposited: e.target.value }))} aria-label="Status"><option value="">Any status</option><option value="false">To deposit</option><option value="true">Deposited</option></select>
        <select className="tax-select" value={flt.source} onChange={e => setFlt(f => ({ ...f, source: e.target.value }))} aria-label="Source"><option value="">All sources</option><option value="manual">Entered here</option><option value="bill">Supplier bills</option><option value="salary">Salary (payroll)</option></select>
        <div style={{ position: 'relative' }}><Search size={14} style={{ position: 'absolute', left: 9, top: 10, color: '#9ca3af' }} /><input className="tax-input tax-search" style={{ paddingLeft: 28 }} placeholder="Name, PAN, challan, bill…" value={flt.q} onChange={e => setFlt(f => ({ ...f, q: e.target.value }))} /></div>
        {Object.values(flt).some(Boolean) && <button type="button" className="tax-link" onClick={() => setFlt({ quarter: '', section: '', deposited: '', source: '', q: '' })}>Clear filters</button>}
        <span className="tax-spacer" />
        {sel.length > 0 && can('approve') && <button type="button" className="pulse-btn-primary" onClick={() => setDlg({ kind: 'deposit', txns: rows.filter(r => sel.includes(r.id)) })}><Landmark size={14} /> Mark {sel.length} deposited</button>}
        <button type="button" className="pulse-btn-secondary" disabled={!rows.length} onClick={() => downloadCsv(`TDS_${fy.long}.csv`, [
          ['Date', r => day(r.payment_date)], ['Deductee', r => r.party_name], ['PAN', r => r.pan], ['Section', r => r.section], ['Source', r => SOURCE_LABEL[r.source]], ['Bill', r => r.bill_number],
          ['Amount', r => r.payment_amount], ['Rate %', r => r.tds_rate], ['TDS', r => r.total_tds], ['Quarter', r => r.quarter], ['Deposited', r => (r.deposited ? 'Yes' : 'No')], ['Challan', r => r.challan_number], ['BSR', r => r.bsr_code], ['Deposit date', r => day(r.challan_date)]], rows)}><FileSpreadsheet size={14} /> CSV</button>
        {can('add') && <button type="button" className="pulse-btn-primary" onClick={() => setDlg({ kind: 'txn' })}><Plus size={14} /> Record TDS</button>}
      </div>
      <Card flush>
        <table className="tax-table">
          <thead><tr><th style={{ width: 28 }} /><th>Date</th><th>Deductee</th><th>Section</th><th>Source</th><th className="num">Amount</th><th className="num">Rate</th><th className="num">TDS</th><th>Status</th><th /></tr></thead>
          <tbody>
            {loading ? <tr><td colSpan={10} className="tax-empty">Loading…</td></tr>
              : rows.length === 0 ? <tr><td colSpan={10} className="tax-empty">No TDS entries for {fy.label}{Object.values(flt).some(Boolean) ? ' with these filters' : ''}. TDS on supplier bills appears here automatically when the bill is approved.</td></tr>
              : rows.map(t => (
                <tr key={t.id} {...rowOpen(() => setOpen(t))}>
                  <td>{!t.deposited && can('approve') && <input type="checkbox" aria-label="Select" checked={sel.includes(t.id)} onChange={() => toggle(t.id)} />}</td>
                  <td>{fmtDate(day(t.payment_date))}</td>
                  <td>{t.party_name}{t.pan ? <div className="tax-card-sub tax-mono">{t.pan}</div> : <div className="tax-card-sub" style={{ color: 'var(--color-danger)' }}>No PAN</div>}</td>
                  <td className="tax-mono">{t.section}</td>
                  <td>{SOURCE_LABEL[t.source] || t.source}{t.bill_number ? <div className="tax-card-sub">{t.bill_number}</div> : null}</td>
                  <td className="num">{inr(t.payment_amount)}</td><td className="num">{t.tds_rate != null ? `${Number(t.tds_rate)}%` : '—'}</td><td className="num"><b>{inr(t.total_tds)}</b></td>
                  <td>{t.deposited ? <Badge tone="success">Deposited</Badge> : <Badge tone="warning">To deposit</Badge>}</td>
                  <td className="tax-actions">
                    {!t.deposited && can('approve') && <button type="button" className="tax-icon-btn" title="Mark deposited" onClick={() => setDlg({ kind: 'deposit', txns: [t] })}><Landmark size={15} /></button>}
                    {!t.deposited && t.source === 'manual' && can('edit') && <button type="button" className="tax-icon-btn" title="Edit" onClick={() => setDlg({ kind: 'txn', initial: t })}><Pencil size={15} /></button>}
                    {!t.deposited && t.source === 'manual' && can('delete') && <button type="button" className="tax-icon-btn is-danger" title="Delete" onClick={() => remove(t)}><Trash2 size={15} /></button>}
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </Card>
      {dlg?.kind === 'txn' && <TxnDialog initial={dlg.initial} deductees={deductees} onClose={() => setDlg(null)} onSaved={done} />}
      {dlg?.kind === 'deposit' && <DepositDialog txns={dlg.txns} onClose={() => setDlg(null)} onSaved={(partial) => { if (!partial) setDlg(null); load(); }} />}
      {open && (
        <RecordDialog title={`TDS — ${open.party_name}`} subtitle={`${open.section} · ${SOURCE_LABEL[open.source] || ''}`} badge={open.deposited ? <Badge tone="success">Deposited</Badge> : <Badge tone="warning">To deposit</Badge>} onClose={() => setOpen(null)}
          fields={[['Payment date', fmtDate(day(open.payment_date))], ['Amount', inr(open.payment_amount)], ['Rate', `${Number(open.tds_rate || 0)}%`], ['TDS', inr(open.tds_amount)], ['Total TDS', inr(open.total_tds)],
            ['Quarter', `${open.quarter} ${open.financial_year}`], ['PAN', open.pan || 'Not on file'], ['Bill', open.bill_number], ['Challan', open.challan_number], ['BSR code', open.bsr_code], ['Deposited on', open.challan_date ? fmtDate(day(open.challan_date)) : null]]} />
      )}
    </>
  );
}

// ── Deductees tab ─────────────────────────────────────────────────────────────
function DeducteesTab({ fy, sections, vendors, can, onChanged }) {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [flt, setFlt] = useState({ status: 'active', section: '', q: '' });
  const [dlg, setDlg] = useState(null);
  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/tds/deductees', { params: { include_inactive: '1', financial_year: fy.long } }); setRows(Array.isArray(r.data) ? r.data : []); }
    catch (e) { toast.error(errText(e, 'Could not load deductees')); }
    finally { setLoading(false); }
  }, [fy.long]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  const list = rows.filter(r => (flt.status === 'all' || (flt.status === 'active' ? r.is_active : !r.is_active))
    && (!flt.section || r.section === flt.section)
    && (!flt.q || [r.party_name, r.pan, r.vendor_name].some(v => String(v || '').toLowerCase().includes(flt.q.toLowerCase()))));
  const openEdit = async (d) => {
    try { const r = await api.get(`/tds/deductees/${d.id}`); setDlg({ initial: r.data }); } catch (e) { toast.error(errText(e)); }
  };
  const remove = async (d) => {
    if (!window.confirm(`Remove ${d.party_name}? If it has TDS history it is deactivated instead.`)) return;
    try { const r = await api.delete(`/tds/deductees/${d.id}`); toast.success(r.data?.message || 'Removed'); load(); onChanged(); } catch (e) { toast.error(errText(e)); }
  };
  const reactivate = async (d) => {
    try { await api.put(`/tds/deductees/${d.id}`, { is_active: true }); toast.success('Reactivated'); load(); onChanged(); } catch (e) { toast.error(errText(e)); }
  };
  const ldcValid = (d) => d.lower_deduction_cert_number && day(d.lower_deduction_valid_to) >= localDate() && day(d.lower_deduction_valid_from) <= localDate();
  return (
    <>
      <div className="tax-toolbar">
        <SubTabs active={flt.status} onChange={s => setFlt(f => ({ ...f, status: s }))} tabs={[{ id: 'active', label: 'Active', count: rows.filter(r => r.is_active).length }, { id: 'inactive', label: 'Deactivated', count: rows.filter(r => !r.is_active).length }, { id: 'all', label: 'All' }]} />
        <select className="tax-select" value={flt.section} onChange={e => setFlt(f => ({ ...f, section: e.target.value }))} aria-label="Section"><option value="">All sections</option>{[...new Set(rows.map(r => r.section))].sort().map(s => <option key={s} value={s}>{s}</option>)}</select>
        <div style={{ position: 'relative' }}><Search size={14} style={{ position: 'absolute', left: 9, top: 10, color: '#9ca3af' }} /><input className="tax-input tax-search" style={{ paddingLeft: 28 }} placeholder="Name, PAN, supplier…" value={flt.q} onChange={e => setFlt(f => ({ ...f, q: e.target.value }))} /></div>
        <span className="tax-spacer" />
        {can('add') && <button type="button" className="pulse-btn-primary" onClick={() => setDlg({})}><Plus size={14} /> Add deductee</button>}
      </div>
      <Card flush>
        <table className="tax-table">
          <thead><tr><th>Deductee</th><th>PAN</th><th>Section</th><th className="num">Threshold</th><th className="num">Rate</th><th>Certificate</th><th className="num">Paid ({fy.label})</th><th className="num">TDS ({fy.label})</th><th /></tr></thead>
          <tbody>
            {loading ? <tr><td colSpan={9} className="tax-empty">Loading…</td></tr>
              : list.length === 0 ? <tr><td colSpan={9} className="tax-empty">No deductees match.</td></tr>
              : list.map(d => (
                <tr key={d.id} {...rowOpen(() => openEdit(d))} style={{ cursor: 'pointer', opacity: d.is_active ? 1 : 0.6 }}>
                  <td>{d.party_name}{d.vendor_name ? <div className="tax-card-sub">Vendor: {d.vendor_name}</div> : null}</td>
                  <td className="tax-mono">{d.pan || <span style={{ color: 'var(--color-danger)' }}>None</span>}</td>
                  <td className="tax-mono">{d.section}</td>
                  <td className="num">{inr(d.threshold_limit, 0)}</td>
                  <td className="num">{Number(d.rate_with_pan)}%</td>
                  <td>{d.lower_deduction_cert_number ? <Badge tone={ldcValid(d) ? 'success' : 'muted'}>{Number(d.lower_deduction_rate)}% {ldcValid(d) ? 'valid' : 'expired'}</Badge> : '—'}</td>
                  <td className="num">{inr(d.payments_this_fy)}</td><td className="num"><b>{inr(d.tds_this_fy)}</b></td>
                  <td className="tax-actions">
                    {can('edit') && <button type="button" className="tax-icon-btn" title="Edit" onClick={() => openEdit(d)}><Pencil size={15} /></button>}
                    {d.is_active && can('delete') && <button type="button" className="tax-icon-btn is-danger" title="Remove" onClick={() => remove(d)}><Trash2 size={15} /></button>}
                    {!d.is_active && can('edit') && <button type="button" className="tax-icon-btn" title="Reactivate" onClick={() => reactivate(d)}><RotateCcw size={15} /></button>}
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </Card>
      {dlg && <DeducteeDialog initial={dlg.initial} sections={sections} vendors={vendors} onClose={() => setDlg(null)} onSaved={() => { setDlg(null); load(); onChanged(); }} />}
    </>
  );
}

// ── Quarterly return (26Q) ────────────────────────────────────────────────────
function QuarterlyTab({ fy }) {
  const toast = useToast();
  const [quarter, setQuarter] = useState(currentQuarter());
  const [sum, setSum] = useState(null);
  const [q26, setQ26] = useState(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    const [a, b] = await Promise.allSettled([
      api.get('/tds/quarterly-summary', { params: { financial_year: fy.long, quarter, source: 'non_salary' } }),
      api.get('/tds/form26q', { params: { financial_year: fy.long, quarter } }),
    ]);
    setSum(a.status === 'fulfilled' ? a.value.data : null);
    setQ26(b.status === 'fulfilled' ? b.value.data : null);
    if (a.status === 'rejected') toast.error(errText(a.reason, 'Could not load the quarterly summary'));
    setLoading(false);
  }, [fy.long, quarter]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  const entries = (q26?.quarters || []).flatMap(qq => qq.sections.flatMap(s => s.entries.map(e => ({ ...e, section: s.section, quarter: qq.quarter }))));
  const noPan = entries.filter(e => e.deductee_pan === 'PANNOTAVBL');
  const undeposited = entries.filter(e => !e.deposited);
  const sections = sum?.by_section || [];
  const max = Math.max(1, ...(sum?.by_quarter || []).map(r => Number(r.total_tds_deducted) || 0));
  return (
    <>
      <div className="tax-toolbar">
        <SubTabs active={quarter} onChange={setQuarter} tabs={QUARTERS.map(q => ({ id: q.v, label: q.l }))} />
        <span className="tax-spacer" />
        <button type="button" className="pulse-btn-secondary" onClick={load} disabled={loading}><RefreshCw size={14} /> Refresh</button>
        <button type="button" className="pulse-btn-primary" disabled={!entries.length} onClick={() => downloadCsv(`Form26Q_${fy.long}_${quarter}.csv`, [
          ['Sl', e => e.sno], ['Section', e => e.section], ['Deductee', e => e.deductee_name], ['PAN', e => e.deductee_pan], ['Type', e => e.deductee_type],
          ['Payment date', e => day(e.payment_date)], ['Amount paid', e => e.amount_paid], ['Rate %', e => e.tds_rate], ['TDS', e => e.total_tds],
          ['Challan', e => e.challan_number], ['BSR', e => e.bsr_code], ['Deposit date', e => day(e.challan_date)]], entries)}><FileSpreadsheet size={14} /> Form 26Q data (CSV)</button>
      </div>
      <div className="tax-kpis">
        <Kpi label={`TDS deducted · ${quarter}`} value={inr(sum?.total_tds_deducted)} />
        <Kpi label="Deposited" value={inr(sum?.total_deposited)} tone="success" />
        <Kpi label="Still to deposit" value={inr(sum?.pending_amount)} tone={Number(sum?.pending_amount) > 0 ? 'danger' : 'success'} />
        <Kpi label="Entries in the return" value={entries.length} sub={noPan.length ? `${noPan.length} without PAN` : undefined} />
      </div>
      {(noPan.length > 0 || undeposited.length > 0) && (
        <Note tone="danger" icon={AlertCircle}>
          Fix before filing {quarter}: {undeposited.length ? `${undeposited.length} deduction(s) not deposited` : ''}{undeposited.length && noPan.length ? ' · ' : ''}{noPan.length ? `${noPan.length} deductee(s) without PAN (higher rate, flagged in the return)` : ''}.
        </Note>
      )}
      <div className="tax-grid-2">
        <Card title="By quarter" sub={`Non-salary TDS, ${fy.label} — salary TDS is filed in Form 138 from Payroll`}>
          {(sum?.by_quarter || []).map(r => (
            <div key={r.quarter} style={{ marginBottom: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}><b>{r.quarter}</b><span>{inr(r.total_tds_deducted)} · pending {inr(r.pending_amount)}</span></div>
              <div style={{ height: 8, background: '#f3f4f6', borderRadius: 4, overflow: 'hidden', marginTop: 4, display: 'flex' }}>
                <div style={{ width: `${(Number(r.total_deposited) / max) * 100}%`, background: 'var(--color-success, #15803d)' }} />
                <div style={{ width: `${(Number(r.pending_amount) / max) * 100}%`, background: 'var(--color-danger, #dc2626)' }} />
              </div>
            </div>
          ))}
          <div className="tax-card-sub">Green = deposited · red = still to deposit</div>
        </Card>
        <Card title={`By section · ${quarter}`} flush>
          <table className="tax-table">
            <thead><tr><th>Section</th><th className="num">Payments</th><th className="num">Deducted</th><th className="num">Deposited</th><th className="num">Pending</th></tr></thead>
            <tbody>
              {sections.length === 0 ? <tr><td colSpan={5} className="tax-empty">No deductions in {quarter}.</td></tr> : sections.map(r => (
                <tr key={r.section}><td className="tax-mono">{r.section}</td><td className="num">{inr(r.total_payment)}</td><td className="num">{inr(r.total_tds_deducted)}</td><td className="num">{inr(r.total_deposited)}</td><td className="num" style={{ color: Number(r.pending_amount) > 0 ? 'var(--color-danger)' : undefined }}>{inr(r.pending_amount)}</td></tr>
              ))}
            </tbody>
          </table>
        </Card>
      </div>
      <Card title={`Form 26Q — ${quarter} ${fy.long}`} sub="Deductee-wise data for the return preparation utility (RPU). Return due: Q1 31 Jul · Q2 31 Oct · Q3 31 Jan · Q4 31 May" flush>
        <table className="tax-table">
          <thead><tr><th>Section</th><th>Deductee</th><th>PAN</th><th>Date</th><th className="num">Paid</th><th className="num">TDS</th><th>Challan</th></tr></thead>
          <tbody>
            {entries.length === 0 ? <tr><td colSpan={7} className="tax-empty">Nothing to report for {quarter}.</td></tr> : entries.map((e, i) => (
              <tr key={i}><td className="tax-mono">{e.section}</td><td>{e.deductee_name}</td><td className="tax-mono">{e.deductee_pan}</td><td>{fmtDate(day(e.payment_date))}</td><td className="num">{inr(e.amount_paid)}</td><td className="num">{inr(e.total_tds)}</td><td>{e.challan_number ? `${e.challan_number} · ${e.bsr_code}` : <Badge tone="warning">Not deposited</Badge>}</td></tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}

// ── Form 16A ──────────────────────────────────────────────────────────────────
export function printCertificate(kind, c) {
  const d = c.certificate_data || c;
  const party = kind === '16A' ? d.deductee : d.collectee;
  const org = kind === '16A' ? d.deductor_details : d.collector_details;
  const lines = kind === '16A' ? d.payment_wise_table : d.receipt_wise_table;
  const body = `
    <h2>Form ${escapeHtml(kind)} — ${kind === '16A' ? 'Certificate of tax deducted at source' : 'Certificate of tax collected at source'}</h2>
    <div class="muted">Certificate ${escapeHtml(d.certificate_number)} · ${escapeHtml(d.financial_year)} · ${escapeHtml(d.quarter)}</div>
    <div class="kv">
      <span>${kind === '16A' ? 'Deductor' : 'Collector'}</span><b>${escapeHtml(org?.name || '')}</b>
      <span>Address</span><span>${escapeHtml(org?.address || '')}</span>
      <span>TAN</span><b>${escapeHtml(org?.tan || 'NOT SET')}</b>
      <span>${kind === '16A' ? 'Deductee' : 'Collectee'}</span><b>${escapeHtml(party?.name || '')}</b>
      <span>PAN</span><b>${escapeHtml(party?.pan || '')}</b>
      <span>Section</span><span>${escapeHtml(d.section || '')}</span>
    </div>
    <h3>${kind === '16A' ? 'Payments and tax deducted' : 'Receipts and tax collected'}</h3>
    <table><thead><tr><th>#</th><th>Date</th><th class="num">${kind === '16A' ? 'Amount paid' : 'Amount received'}</th><th class="num">Tax</th><th>Challan</th><th>BSR</th><th>Deposited on</th></tr></thead><tbody>
    ${(lines || []).map(l => `<tr><td>${escapeHtml(l.sno)}</td><td>${escapeHtml(fmtDate(day(l.payment_date || l.receipt_date)))}</td><td class="num">${escapeHtml(inr(l.amount_paid ?? l.amount_received))}</td><td class="num">${escapeHtml(inr(l.tds_deposited ?? l.tcs_deposited))}</td><td>${escapeHtml(l.challan_number || '')}</td><td>${escapeHtml(l.bsr_code || '')}</td><td>${escapeHtml(fmtDate(day(l.date_of_deposit)))}</td></tr>`).join('')}
    </tbody></table>
    <div class="kv"><span>Total amount</span><b>${escapeHtml(inr(d.total_payment ?? d.total_receipt))}</b><span>Total tax</span><b>${escapeHtml(inr(d.total_tds ?? d.total_tcs))}</b></div>
    <p class="muted">The certificate to issue to the party is the one downloaded from TRACES; this sheet is the working copy from Pulse.</p>`;
  return printHtml(`Form ${kind} ${d.certificate_number}`, body);
}

function Form16aTab({ fy, deductees, can }) {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [quarter, setQuarter] = useState('');
  const [dlg, setDlg] = useState(false);
  const [f, setF] = useState({ deductee_id: '', quarter: currentQuarter() });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState(null);
  const load = useCallback(async () => {
    try { const r = await api.get('/tds/form16a', { params: { financial_year: fy.long, quarter: quarter || undefined } }); setRows(Array.isArray(r.data) ? r.data : []); }
    catch (e) { toast.error(errText(e, 'Could not load certificates')); }
  }, [fy.long, quarter]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  const generate = async () => {
    setBusy(true); setErr('');
    try { const r = await api.post('/tds/form16a/generate', { ...f, financial_year: fy.long }); toast.success('Form 16A generated'); setDlg(false); load(); setOpen(r.data); }
    catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <>
      <div className="tax-toolbar">
        <SubTabs active={quarter} onChange={setQuarter} tabs={[{ id: '', label: 'All quarters' }, ...QUARTERS.map(q => ({ id: q.v, label: q.v }))]} />
        <span className="tax-spacer" />
        {can('add') && <button type="button" className="pulse-btn-primary" onClick={() => { setErr(''); setDlg(true); }}><Plus size={14} /> Generate Form 16A</button>}
      </div>
      <Note>Form 16A is due 15 days after the quarterly return. Generate it here once every deduction in the quarter is deposited; the copy you give the deductee is downloaded from TRACES.</Note>
      <Card flush>
        <table className="tax-table">
          <thead><tr><th>Certificate</th><th>Deductee</th><th>Section</th><th>Quarter</th><th className="num">Paid</th><th className="num">TDS</th><th>Issued</th><th /></tr></thead>
          <tbody>
            {rows.length === 0 ? <tr><td colSpan={8} className="tax-empty">No certificates for {fy.label}{quarter ? ` ${quarter}` : ''}.</td></tr> : rows.map(c => (
              <tr key={c.id} {...rowOpen(() => setOpen(c))}>
                <td className="tax-link tax-mono">{c.certificate_number}</td><td>{c.party_name || '—'}</td><td className="tax-mono">{c.section || c.certificate_data?.section}</td><td>{c.quarter}</td>
                <td className="num">{inr(c.total_payment)}</td><td className="num"><b>{inr(c.total_tds)}</b></td><td>{fmtDate(day(c.issued_date))}</td>
                <td className="tax-actions"><button type="button" className="tax-icon-btn" title="Print" onClick={() => { if (!printCertificate('16A', c)) toast.error('Allow pop-ups to print.'); }}><Printer size={15} /></button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {dlg && (
        <FormDialog title="Generate Form 16A" subtitle={fy.label} onClose={() => setDlg(false)} onSubmit={generate} submitLabel="Generate" busy={busy} error={err} width={480}>
          <div className="tax-form">
            <Field label="Deductee" span><select className="tax-select" required value={f.deductee_id} onChange={e => setF(p => ({ ...p, deductee_id: e.target.value }))}><option value="">Choose…</option>{deductees.map(d => <option key={d.id} value={d.id}>{d.party_name} · {d.section}</option>)}</select></Field>
            <Field label="Quarter" span><select className="tax-select" value={f.quarter} onChange={e => setF(p => ({ ...p, quarter: e.target.value }))}>{QUARTERS.map(q => <option key={q.v} value={q.v}>{q.l}</option>)}</select></Field>
          </div>
        </FormDialog>
      )}
      {open && (
        <RecordDialog title={`Form 16A ${open.certificate_number}`} subtitle={`${open.certificate_data?.deductee?.name || open.party_name} · ${open.quarter} ${open.financial_year}`} onClose={() => setOpen(null)}
          fields={[['Deductor', open.certificate_data?.deductor_details?.name], ['TAN', open.certificate_data?.deductor_details?.tan || 'Not set'], ['Deductee PAN', open.certificate_data?.deductee?.pan], ['Section', open.certificate_data?.section], ['Total paid', inr(open.total_payment)], ['Total TDS', inr(open.total_tds)]]}
          actions={<button type="button" className="pulse-btn-primary" onClick={() => printCertificate('16A', open)}><Printer size={14} /> Print</button>}>
          <table className="tax-table"><thead><tr><th>#</th><th>Date</th><th className="num">Paid</th><th className="num">TDS</th><th>Challan</th></tr></thead>
            <tbody>{(open.certificate_data?.payment_wise_table || []).map(l => <tr key={l.sno}><td>{l.sno}</td><td>{fmtDate(day(l.payment_date))}</td><td className="num">{inr(l.amount_paid)}</td><td className="num">{inr(l.tds_deposited)}</td><td>{l.challan_number} · {l.bsr_code}</td></tr>)}</tbody></table>
        </RecordDialog>
      )}
    </>
  );
}

// ── 194Q tracker ──────────────────────────────────────────────────────────────
function Tracker194Q({ fy }) {
  const [d, setD] = useState(null);
  useEffect(() => { api.get('/tds/194q-tracker', { params: { financial_year: fy.long } }).then(r => setD(r.data)).catch(() => setD(null)); }, [fy.long]);
  const v = d?.vendors || [];
  return (
    <>
      <Note>Section 194Q: if your turnover last year was above ₹10 crore, deduct 0.1% on purchases of goods from a seller once this year&apos;s purchases from them pass ₹50 lakh.</Note>
      <Card title={`Purchases by supplier — ${fy.label}`} flush>
        <table className="tax-table">
          <thead><tr><th>Supplier</th><th>PAN</th><th className="num">Bills</th><th className="num">Purchases (taxable)</th><th>Threshold</th><th className="num">194Q due</th><th className="num">Deducted</th><th className="num">Balance</th></tr></thead>
          <tbody>
            {v.length === 0 ? <tr><td colSpan={8} className="tax-empty">No approved supplier bills in {fy.label}.</td></tr> : v.map(r => (
              <tr key={r.supplier_id}><td>{r.supplier_name}</td><td className="tax-mono">{r.pan || '—'}</td><td className="num">{r.invoice_count}</td><td className="num">{inr(r.taxable_purchases)}</td>
                <td>{r.threshold_crossed ? <Badge tone="danger">Crossed</Badge> : <Badge tone="muted">{Math.round((r.taxable_purchases / (d.threshold_limit || 1)) * 100)}%</Badge>}</td>
                <td className="num">{inr(r.tds_applicable)}</td><td className="num">{inr(r.tds_already_deducted)}</td><td className="num" style={{ color: r.tds_balance_due > 0 ? 'var(--color-danger)' : undefined }}>{inr(r.tds_balance_due)}</td></tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}

export default function TDSManagement() {
  const can = usePerms();
  const fy = useTaxFY();
  const [tab, setTab] = useState('transactions');
  const [sections, setSections] = useState({});
  const [deductees, setDeductees] = useState([]);
  const [vendors, setVendors] = useState([]);
  const loadDeductees = useCallback(() => api.get('/tds/deductees').then(r => setDeductees(Array.isArray(r.data) ? r.data : [])).catch(() => setDeductees([])), []);
  useEffect(() => {
    api.get('/tds/sections').then(r => setSections(r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? r.data : {})).catch(() => setSections({}));
    api.get('/finance/payment-batches/payees').then(r => setVendors(Array.isArray(r.data) ? r.data : [])).catch(() => setVendors([]));
    loadDeductees();
  }, [loadDeductees]);
  const TABS = useMemo(() => [
    { id: 'transactions', label: 'Deductions', icon: ListChecks },
    { id: 'deductees', label: 'Deductees', icon: Users, count: deductees.length },
    { id: 'quarterly', label: 'Quarterly return (26Q)', icon: FileText },
    { id: 'form16a', label: 'Form 16A', icon: BadgeCheck },
    { id: '194q', label: '194Q tracker', icon: ShoppingCart },
  ], [deductees.length]);
  return (
    <div className="tax-root">
      <div className="tax-toolbar">
        <SubTabs tabs={TABS} active={tab} onChange={setTab} />
        <span className="tax-spacer" />
        <FYSelector compact />
      </div>
      {tab === 'transactions' && <TransactionsTab fy={fy} deductees={deductees} sections={sections} can={can} reloadDeductees={loadDeductees} />}
      {tab === 'deductees' && <DeducteesTab fy={fy} sections={sections} vendors={vendors} can={can} onChanged={loadDeductees} />}
      {tab === 'quarterly' && <QuarterlyTab fy={fy} />}
      {tab === 'form16a' && <Form16aTab fy={fy} deductees={deductees} can={can} />}
      {tab === '194q' && <Tracker194Q fy={fy} />}
    </div>
  );
}
