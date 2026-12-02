// Finance → Tax & Compliance → TCS (rebuilt 1 Dec 26).
// Fixed: own hero inside the hub; window.prompt() for the challan (no BSR,
// today's date forced); amounts recorded from the browser; collectees not
// editable; buyer typed free-hand (never linked to the customer); FY typed as
// text; default section 206C(1H), which was omitted from 1 Apr 2025.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, FileSpreadsheet, Printer, Pencil, Trash2, Landmark, Search, Users, ListChecks, FileText, BadgeCheck, RotateCcw, AlertCircle, RefreshCw } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { useAuth } from '@/context/AuthContext';
import FYSelector from '@/components/core/FYSelector';
import { RecordDialog, rowOpen } from '@/components/pulse-ui';
import { printCertificate } from './TDSManagement';
import {
  inr, fmtDate, errText, useTaxFY, QUARTERS, currentQuarter, SubTabs, Kpi, Card, Badge, Note, FormDialog, Field,
  downloadCsv, sumBy, localDate,
} from '../components/tax/taxUi';

const day = (v) => (v ? String(v).slice(0, 10) : '');

function CollecteeDialog({ initial, sections, customers, onClose, onSaved }) {
  const toast = useToast();
  const editing = !!initial?.id;
  const live = Object.entries(sections).filter(([, v]) => !v.omitted_from || editing);
  const [f, setF] = useState(() => Object.assign({ party_name: '', pan: '', collectee_type: 'company', section: live[0]?.[0] || '206C(1)-scrap', threshold_limit: '', rate_with_pan: '', rate_without_pan: '' },
    Object.fromEntries(Object.entries(initial || {}).map(([k, v]) => [k, v ?? ''])), { party_id: initial?.party_id || '' }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const pickSection = (sec) => { const m = sections[sec] || {}; setF(p => ({ ...p, section: sec, threshold_limit: String(m.threshold ?? ''), rate_with_pan: String(m.rate_with_pan ?? ''), rate_without_pan: String(m.rate_without_pan ?? '') })); };
  useEffect(() => { if (!editing && f.threshold_limit === '' && sections[f.section]) pickSection(f.section); }, [sections]); // eslint-disable-line react-hooks/exhaustive-deps
  const pickCustomer = (id) => { const c = customers.find(x => x.id === id); setF(p => ({ ...p, party_id: id, party_name: c ? c.name : p.party_name, pan: c?.pan && !p.pan ? c.pan : p.pan })); };
  const save = async () => {
    setBusy(true); setErr('');
    try {
      if (editing) await api.put(`/tcs/collectees/${initial.id}`, f); else await api.post('/tcs/collectees', f);
      toast.success(editing ? 'Collectee updated' : 'Collectee added'); onSaved();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <FormDialog title={editing ? `Edit ${initial.party_name}` : 'Add collectee'} subtitle="A buyer you collect TCS from" onClose={onClose} onSubmit={save} busy={busy} error={err}>
      <div className="tax-form">
        <Field label="Customer">
          <select className="tax-select" value={f.party_id} onChange={e => pickCustomer(e.target.value)}>
            <option value="">— Not in the customer list —</option>
            {customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </Field>
        <Field label="Buyer name"><input className="tax-input" required value={f.party_name} onChange={e => set('party_name', e.target.value)} /></Field>
        <Field label="PAN" hint="Without a valid PAN the rate is at least 5% (s.206CC)"><input className="tax-input tax-mono" maxLength={10} value={f.pan || ''} onChange={e => set('pan', e.target.value.toUpperCase())} placeholder="AAAAA9999A" /></Field>
        <Field label="Buyer type"><select className="tax-select" value={f.collectee_type} onChange={e => set('collectee_type', e.target.value)}><option value="company">Company</option><option value="firm">Firm / LLP</option><option value="individual">Individual</option><option value="huf">HUF</option></select></Field>
        <Field label="Section" span hint={sections[f.section]?.note}>
          <select className="tax-select" value={f.section} onChange={e => pickSection(e.target.value)}>
            {live.map(([k, v]) => <option key={k} value={k}>{k} — {v.description}</option>)}
          </select>
        </Field>
        <Field label="Yearly threshold (₹)"><input className="tax-input" type="number" min="0" value={f.threshold_limit} onChange={e => set('threshold_limit', e.target.value)} /></Field>
        <Field label="Rate with PAN (%)"><input className="tax-input" type="number" min="0" max="100" step="0.01" value={f.rate_with_pan} onChange={e => set('rate_with_pan', e.target.value)} /></Field>
        <Field label="Rate without PAN (%)"><input className="tax-input" type="number" min="0" max="100" step="0.01" value={f.rate_without_pan} onChange={e => set('rate_without_pan', e.target.value)} /></Field>
      </div>
    </FormDialog>
  );
}

function TcsTxnDialog({ initial, collectees, onClose, onSaved }) {
  const toast = useToast();
  const editing = !!initial?.id;
  const [f, setF] = useState({ collectee_id: initial?.collectee_id ? String(initial.collectee_id) : '', receipt_amount: initial?.receipt_amount ?? '', receipt_date: day(initial?.receipt_date) || localDate() });
  const [p, setP] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!f.collectee_id || !(Number(f.receipt_amount) > 0) || !f.receipt_date) { setP(null); return undefined; }
    const t = setTimeout(() => api.post('/tcs/compute', f).then(r => { setP(r.data); setErr(''); }).catch(e => { setP(null); setErr(errText(e)); }), 300);
    return () => clearTimeout(t);
  }, [f.collectee_id, f.receipt_amount, f.receipt_date]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    setBusy(true); setErr('');
    try { if (editing) await api.put(`/tcs/transactions/${initial.id}`, f); else await api.post('/tcs/transactions', f); toast.success('Saved'); onSaved(); }
    catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <FormDialog title={editing ? 'Edit collection' : 'Record TCS collected'} onClose={onClose} onSubmit={save} busy={busy} error={err} submitLabel={editing ? 'Save' : 'Record'} width={540}>
      <div className="tax-form">
        <Field label="Collectee" span><select className="tax-select" required value={f.collectee_id} onChange={e => setF(x => ({ ...x, collectee_id: e.target.value }))}><option value="">Choose…</option>{collectees.filter(c => c.is_active || String(c.id) === f.collectee_id).map(c => <option key={c.id} value={c.id}>{c.party_name} · {c.section}</option>)}</select></Field>
        <Field label="Amount received / billed (₹)"><input className="tax-input" type="number" min="0.01" step="0.01" required value={f.receipt_amount} onChange={e => setF(x => ({ ...x, receipt_amount: e.target.value }))} /></Field>
        <Field label="Date"><input className="tax-input" type="date" required max={localDate()} value={f.receipt_date} onChange={e => setF(x => ({ ...x, receipt_date: e.target.value }))} /></Field>
      </div>
      {p && (
        <div style={{ marginTop: 14 }}>
          <table className="tax-table"><tbody>
            <tr><td>Taxable part</td><td className="num">{inr(p.taxable_base)}</td></tr>
            <tr><td>Rate</td><td className="num">{p.tcs_rate}%</td></tr>
            <tr><td><b>TCS to collect</b></td><td className="num"><b>{inr(p.total_tcs)}</b></td></tr>
            <tr><td>Collect from the buyer (incl. TCS)</td><td className="num">{inr(p.amount_collectible)}</td></tr>
          </tbody></table>
          <div className="tax-note n-info" style={{ marginTop: 10 }}>{p.breakdown_note}</div>
        </div>
      )}
    </FormDialog>
  );
}

function TcsDepositDialog({ txns, onClose, onSaved }) {
  const toast = useToast();
  const [f, setF] = useState({ challan_number: '', bsr_code: '', challan_date: localDate() });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    setBusy(true); setErr(''); let ok = 0;
    try { for (const t of txns) { await api.post(`/tcs/transactions/${t.id}/mark-deposited`, f); ok++; } toast.success(`${ok} collection(s) marked deposited`); onSaved(); }
    catch (e) { setErr(`${ok ? `${ok} saved, then: ` : ''}${errText(e)}`); if (ok) onSaved(true); } finally { setBusy(false); }
  };
  return (
    <FormDialog title="Mark deposited" subtitle={`${txns.length} collection(s) · ${inr(sumBy(txns, 'total_tcs'))} — challan ITNS 281`} onClose={onClose} onSubmit={save} busy={busy} error={err} submitLabel="Mark deposited" width={500}>
      <div className="tax-form">
        <Field label="Challan serial number" span><input className="tax-input" required value={f.challan_number} onChange={e => setF(p => ({ ...p, challan_number: e.target.value }))} /></Field>
        <Field label="BSR code" hint="7 digits"><input className="tax-input tax-mono" required maxLength={7} pattern="[0-9]{7}" value={f.bsr_code} onChange={e => setF(p => ({ ...p, bsr_code: e.target.value.replace(/\D/g, '') }))} /></Field>
        <Field label="Deposit date"><input className="tax-input" type="date" required max={localDate()} value={f.challan_date} onChange={e => setF(p => ({ ...p, challan_date: e.target.value }))} /></Field>
      </div>
    </FormDialog>
  );
}

function CollectionsTab({ fy, collectees, can, reloadCollectees }) {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [flt, setFlt] = useState({ quarter: '', deposited: '', q: '' });
  const [dlg, setDlg] = useState(null);
  const [sel, setSel] = useState([]);
  const [open, setOpen] = useState(null);
  const load = useCallback(async () => {
    try {
      const params = { financial_year: fy.long };
      Object.entries(flt).forEach(([k, v]) => { if (v) params[k] = v; });
      const r = await api.get('/tcs/transactions', { params }); setRows(Array.isArray(r.data) ? r.data : []); setSel([]);
    } catch (e) { toast.error(errText(e, 'Could not load TCS entries')); }
  }, [fy.long, flt.quarter, flt.deposited, flt.q]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const t = setTimeout(load, flt.q ? 300 : 0); return () => clearTimeout(t); }, [load]);
  const pending = rows.filter(r => !r.deposited);
  const remove = async (t) => {
    if (!window.confirm(`Delete the ₹${Number(t.total_tcs).toLocaleString('en-IN')} collection from ${t.party_name}?`)) return;
    try { await api.delete(`/tcs/transactions/${t.id}`); toast.success('Deleted'); load(); } catch (e) { toast.error(errText(e)); }
  };
  return (
    <>
      <div className="tax-kpis">
        <Kpi label="TCS collected" value={inr(sumBy(rows, 'total_tcs'))} sub={`${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}`} />
        <Kpi label="Deposited" value={inr(sumBy(rows.filter(r => r.deposited), 'total_tcs'))} tone="success" onClick={() => setFlt(f => ({ ...f, deposited: 'true' }))} />
        <Kpi label="Still to deposit" value={inr(sumBy(pending, 'total_tcs'))} tone={pending.length ? 'danger' : 'success'} sub="due by the 7th of next month" onClick={() => setFlt(f => ({ ...f, deposited: 'false' }))} />
        <Kpi label="Receipts covered" value={inr(sumBy(rows, 'receipt_amount'))} />
      </div>
      <div className="tax-toolbar">
        <select className="tax-select" value={flt.quarter} onChange={e => setFlt(f => ({ ...f, quarter: e.target.value }))} aria-label="Quarter"><option value="">All quarters</option>{QUARTERS.map(q => <option key={q.v} value={q.v}>{q.l}</option>)}</select>
        <select className="tax-select" value={flt.deposited} onChange={e => setFlt(f => ({ ...f, deposited: e.target.value }))} aria-label="Status"><option value="">Any status</option><option value="false">To deposit</option><option value="true">Deposited</option></select>
        <div style={{ position: 'relative' }}><Search size={14} style={{ position: 'absolute', left: 9, top: 10, color: '#9ca3af' }} /><input className="tax-input tax-search" style={{ paddingLeft: 28 }} placeholder="Buyer, PAN, challan…" value={flt.q} onChange={e => setFlt(f => ({ ...f, q: e.target.value }))} /></div>
        {Object.values(flt).some(Boolean) && <button type="button" className="tax-link" onClick={() => setFlt({ quarter: '', deposited: '', q: '' })}>Clear filters</button>}
        <span className="tax-spacer" />
        {sel.length > 0 && can('edit') && <button type="button" className="pulse-btn-primary" onClick={() => setDlg({ kind: 'deposit', txns: rows.filter(r => sel.includes(r.id)) })}><Landmark size={14} /> Mark {sel.length} deposited</button>}
        <button type="button" className="pulse-btn-secondary" disabled={!rows.length} onClick={() => downloadCsv(`TCS_${fy.long}.csv`, [
          ['Date', r => day(r.receipt_date)], ['Collectee', r => r.party_name], ['PAN', r => r.pan], ['Section', r => r.section], ['Amount', r => r.receipt_amount], ['Rate %', r => r.tcs_rate],
          ['TCS', r => r.total_tcs], ['Quarter', r => r.quarter], ['Deposited', r => (r.deposited ? 'Yes' : 'No')], ['Challan', r => r.challan_number], ['BSR', r => r.bsr_code]], rows)}><FileSpreadsheet size={14} /> CSV</button>
        {can('add') && <button type="button" className="pulse-btn-primary" onClick={() => setDlg({ kind: 'txn' })}><Plus size={14} /> Record TCS</button>}
      </div>
      <Card flush>
        <table className="tax-table">
          <thead><tr><th style={{ width: 28 }} /><th>Date</th><th>Collectee</th><th>Section</th><th className="num">Amount</th><th className="num">Rate</th><th className="num">TCS</th><th>Status</th><th /></tr></thead>
          <tbody>
            {rows.length === 0 ? <tr><td colSpan={9} className="tax-empty">No TCS entries for {fy.label}.</td></tr> : rows.map(t => (
              <tr key={t.id} {...rowOpen(() => setOpen(t))}>
                <td>{!t.deposited && can('edit') && <input type="checkbox" aria-label="Select" checked={sel.includes(t.id)} onChange={() => setSel(s => (s.includes(t.id) ? s.filter(x => x !== t.id) : [...s, t.id]))} />}</td>
                <td>{fmtDate(day(t.receipt_date))}</td><td>{t.party_name || '—'}<div className="tax-card-sub tax-mono">{t.pan || 'No PAN'}</div></td><td className="tax-mono">{t.section}</td>
                <td className="num">{inr(t.receipt_amount)}</td><td className="num">{t.tcs_rate != null ? `${Number(t.tcs_rate)}%` : '—'}</td><td className="num"><b>{inr(t.total_tcs)}</b></td>
                <td>{t.deposited ? <Badge tone="success">Deposited</Badge> : <Badge tone="warning">To deposit</Badge>}</td>
                <td className="tax-actions">
                  {!t.deposited && can('edit') && <button type="button" className="tax-icon-btn" title="Mark deposited" onClick={() => setDlg({ kind: 'deposit', txns: [t] })}><Landmark size={15} /></button>}
                  {!t.deposited && can('edit') && <button type="button" className="tax-icon-btn" title="Edit" onClick={() => setDlg({ kind: 'txn', initial: t })}><Pencil size={15} /></button>}
                  {!t.deposited && can('delete') && <button type="button" className="tax-icon-btn is-danger" title="Delete" onClick={() => remove(t)}><Trash2 size={15} /></button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {dlg?.kind === 'txn' && <TcsTxnDialog initial={dlg.initial} collectees={collectees} onClose={() => setDlg(null)} onSaved={() => { setDlg(null); load(); reloadCollectees(); }} />}
      {dlg?.kind === 'deposit' && <TcsDepositDialog txns={dlg.txns} onClose={() => setDlg(null)} onSaved={(partial) => { if (!partial) setDlg(null); load(); }} />}
      {open && <RecordDialog title={`TCS — ${open.party_name}`} subtitle={open.section} onClose={() => setOpen(null)}
        fields={[['Date', fmtDate(day(open.receipt_date))], ['Amount', inr(open.receipt_amount)], ['Rate', `${Number(open.tcs_rate || 0)}%`], ['TCS', inr(open.total_tcs)], ['Quarter', `${open.quarter} ${open.financial_year}`], ['Challan', open.challan_number], ['BSR code', open.bsr_code], ['Deposited on', open.challan_date ? fmtDate(day(open.challan_date)) : null]]} />}
    </>
  );
}

function CollecteesTab({ fy, sections, customers, can, onChanged }) {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [status, setStatus] = useState('active');
  const [q, setQ] = useState('');
  const [dlg, setDlg] = useState(null);
  const load = useCallback(async () => {
    try { const r = await api.get('/tcs/collectees', { params: { include_inactive: '1', financial_year: fy.long } }); setRows(Array.isArray(r.data) ? r.data : []); }
    catch (e) { toast.error(errText(e, 'Could not load collectees')); }
  }, [fy.long]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  const list = rows.filter(r => (status === 'all' || (status === 'active' ? r.is_active : !r.is_active)) && (!q || [r.party_name, r.pan, r.customer_name].some(v => String(v || '').toLowerCase().includes(q.toLowerCase()))));
  const openEdit = async (c) => { try { const r = await api.get(`/tcs/collectees/${c.id}`); setDlg({ initial: r.data }); } catch (e) { toast.error(errText(e)); } };
  const remove = async (c) => {
    if (!window.confirm(`Remove ${c.party_name}? If it has TCS history it is deactivated instead.`)) return;
    try { const r = await api.delete(`/tcs/collectees/${c.id}`); toast.success(r.data?.message || 'Removed'); load(); onChanged(); } catch (e) { toast.error(errText(e)); }
  };
  const reactivate = async (c) => { try { await api.put(`/tcs/collectees/${c.id}`, { is_active: true }); toast.success('Reactivated'); load(); onChanged(); } catch (e) { toast.error(errText(e)); } };
  return (
    <>
      <div className="tax-toolbar">
        <SubTabs active={status} onChange={setStatus} tabs={[{ id: 'active', label: 'Active', count: rows.filter(r => r.is_active).length }, { id: 'inactive', label: 'Deactivated', count: rows.filter(r => !r.is_active).length }, { id: 'all', label: 'All' }]} />
        <div style={{ position: 'relative' }}><Search size={14} style={{ position: 'absolute', left: 9, top: 10, color: '#9ca3af' }} /><input className="tax-input tax-search" style={{ paddingLeft: 28 }} placeholder="Buyer, PAN…" value={q} onChange={e => setQ(e.target.value)} /></div>
        <span className="tax-spacer" />
        {can('add') && <button type="button" className="pulse-btn-primary" onClick={() => setDlg({})}><Plus size={14} /> Add collectee</button>}
      </div>
      <Card flush>
        <table className="tax-table">
          <thead><tr><th>Buyer</th><th>PAN</th><th>Section</th><th className="num">Threshold</th><th className="num">Rate</th><th className="num">Received ({fy.label})</th><th className="num">TCS ({fy.label})</th><th /></tr></thead>
          <tbody>
            {list.length === 0 ? <tr><td colSpan={8} className="tax-empty">No collectees match.</td></tr> : list.map(c => (
              <tr key={c.id} {...rowOpen(() => openEdit(c))} style={{ cursor: 'pointer', opacity: c.is_active ? 1 : 0.6 }}>
                <td>{c.party_name}{c.customer_name ? <div className="tax-card-sub">Customer: {c.customer_name}</div> : null}</td>
                <td className="tax-mono">{c.pan || <span style={{ color: 'var(--color-danger)' }}>None</span>}</td>
                <td className="tax-mono">{c.section}{sections[c.section]?.omitted_from ? <div><Badge tone="danger">Omitted</Badge></div> : null}</td>
                <td className="num">{inr(c.threshold_limit, 0)}</td><td className="num">{c.rate_with_pan != null ? `${Number(c.rate_with_pan)}%` : '—'}</td>
                <td className="num">{inr(c.receipts_this_fy)}</td><td className="num"><b>{inr(c.tcs_this_fy)}</b></td>
                <td className="tax-actions">
                  {can('edit') && <button type="button" className="tax-icon-btn" title="Edit" onClick={() => openEdit(c)}><Pencil size={15} /></button>}
                  {c.is_active && can('delete') && <button type="button" className="tax-icon-btn is-danger" title="Remove" onClick={() => remove(c)}><Trash2 size={15} /></button>}
                  {!c.is_active && can('edit') && <button type="button" className="tax-icon-btn" title="Reactivate" onClick={() => reactivate(c)}><RotateCcw size={15} /></button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {dlg && <CollecteeDialog initial={dlg.initial} sections={sections} customers={customers} onClose={() => setDlg(null)} onSaved={() => { setDlg(null); load(); onChanged(); }} />}
    </>
  );
}

function Quarterly27EQ({ fy }) {
  const [quarter, setQuarter] = useState(currentQuarter());
  const [sum, setSum] = useState(null);
  const [eq, setEq] = useState(null);
  const load = useCallback(async () => {
    const [a, b] = await Promise.allSettled([
      api.get('/tcs/quarterly-summary', { params: { financial_year: fy.long, quarter } }),
      api.get('/tcs/form27eq', { params: { financial_year: fy.long, quarter } }),
    ]);
    setSum(a.status === 'fulfilled' ? a.value.data : null); setEq(b.status === 'fulfilled' ? b.value.data : null);
  }, [fy.long, quarter]);
  useEffect(() => { load(); }, [load]);
  const entries = (eq?.quarters || []).flatMap(qq => qq.sections.flatMap(s => s.entries.map(e => ({ ...e, section: s.section }))));
  const undeposited = entries.filter(e => !e.deposited);
  return (
    <>
      <div className="tax-toolbar">
        <SubTabs active={quarter} onChange={setQuarter} tabs={QUARTERS.map(q => ({ id: q.v, label: q.l }))} />
        <span className="tax-spacer" />
        <button type="button" className="pulse-btn-secondary" onClick={load}><RefreshCw size={14} /> Refresh</button>
        <button type="button" className="pulse-btn-primary" disabled={!entries.length} onClick={() => downloadCsv(`Form27EQ_${fy.long}_${quarter}.csv`, [
          ['Sl', e => e.sno], ['Section', e => e.section], ['Collectee', e => e.collectee_name], ['PAN', e => e.collectee_pan], ['Date', e => day(e.receipt_date)],
          ['Amount', e => e.amount_received], ['Rate %', e => e.tcs_rate], ['TCS', e => e.total_tcs], ['Challan', e => e.challan_number], ['BSR', e => e.bsr_code]], entries)}><FileSpreadsheet size={14} /> Form 27EQ data (CSV)</button>
      </div>
      <div className="tax-kpis">
        <Kpi label={`TCS collected · ${quarter}`} value={inr(sum?.total_tcs_collected)} />
        <Kpi label="Deposited" value={inr(sum?.total_deposited)} tone="success" />
        <Kpi label="Still to deposit" value={inr(sum?.pending_amount)} tone={Number(sum?.pending_amount) > 0 ? 'danger' : 'success'} />
        <Kpi label="Entries" value={entries.length} />
      </div>
      {undeposited.length > 0 && <Note tone="danger" icon={AlertCircle}>{undeposited.length} collection(s) in {quarter} are not deposited — deposit them before filing 27EQ (due 15 Jul / 15 Oct / 15 Jan / 15 May).</Note>}
      <Card title={`Form 27EQ — ${quarter} ${fy.long}`} flush>
        <table className="tax-table">
          <thead><tr><th>Section</th><th>Collectee</th><th>PAN</th><th>Date</th><th className="num">Received</th><th className="num">TCS</th><th>Challan</th></tr></thead>
          <tbody>
            {entries.length === 0 ? <tr><td colSpan={7} className="tax-empty">Nothing to report for {quarter}.</td></tr> : entries.map((e, i) => (
              <tr key={i}><td className="tax-mono">{e.section}</td><td>{e.collectee_name}</td><td className="tax-mono">{e.collectee_pan}</td><td>{fmtDate(day(e.receipt_date))}</td><td className="num">{inr(e.amount_received)}</td><td className="num">{inr(e.total_tcs)}</td><td>{e.challan_number ? `${e.challan_number} · ${e.bsr_code}` : <Badge tone="warning">Not deposited</Badge>}</td></tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}

function Form27DTab({ fy, collectees, can }) {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [quarter, setQuarter] = useState('');
  const [dlg, setDlg] = useState(false);
  const [f, setF] = useState({ collectee_id: '', quarter: currentQuarter() });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState(null);
  const load = useCallback(async () => {
    try { const r = await api.get('/tcs/form27d', { params: { financial_year: fy.long, quarter: quarter || undefined } }); setRows(Array.isArray(r.data) ? r.data : []); }
    catch (e) { toast.error(errText(e, 'Could not load certificates')); }
  }, [fy.long, quarter]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  const generate = async () => {
    setBusy(true); setErr('');
    try { const r = await api.post('/tcs/form27d/generate', { ...f, financial_year: fy.long }); toast.success('Form 27D generated'); setDlg(false); load(); setOpen(r.data); }
    catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <>
      <div className="tax-toolbar">
        <SubTabs active={quarter} onChange={setQuarter} tabs={[{ id: '', label: 'All quarters' }, ...QUARTERS.map(q => ({ id: q.v, label: q.v }))]} />
        <span className="tax-spacer" />
        {can('add') && <button type="button" className="pulse-btn-primary" onClick={() => { setErr(''); setDlg(true); }}><Plus size={14} /> Generate Form 27D</button>}
      </div>
      <Card flush>
        <table className="tax-table">
          <thead><tr><th>Certificate</th><th>Collectee</th><th>Quarter</th><th className="num">Received</th><th className="num">TCS</th><th>Issued</th><th /></tr></thead>
          <tbody>
            {rows.length === 0 ? <tr><td colSpan={7} className="tax-empty">No certificates for {fy.label}{quarter ? ` ${quarter}` : ''}.</td></tr> : rows.map(c => (
              <tr key={c.id} {...rowOpen(() => setOpen(c))}>
                <td className="tax-link tax-mono">{c.certificate_number}</td><td>{c.party_name || '—'}</td><td>{c.quarter}</td><td className="num">{inr(c.total_receipt)}</td><td className="num"><b>{inr(c.total_tcs)}</b></td><td>{fmtDate(day(c.issued_date))}</td>
                <td className="tax-actions"><button type="button" className="tax-icon-btn" title="Print" onClick={() => { if (!printCertificate('27D', c)) toast.error('Allow pop-ups to print.'); }}><Printer size={15} /></button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {dlg && (
        <FormDialog title="Generate Form 27D" subtitle={fy.label} onClose={() => setDlg(false)} onSubmit={generate} submitLabel="Generate" busy={busy} error={err} width={480}>
          <div className="tax-form">
            <Field label="Collectee" span><select className="tax-select" required value={f.collectee_id} onChange={e => setF(p => ({ ...p, collectee_id: e.target.value }))}><option value="">Choose…</option>{collectees.map(c => <option key={c.id} value={c.id}>{c.party_name} · {c.section}</option>)}</select></Field>
            <Field label="Quarter" span><select className="tax-select" value={f.quarter} onChange={e => setF(p => ({ ...p, quarter: e.target.value }))}>{QUARTERS.map(q => <option key={q.v} value={q.v}>{q.l}</option>)}</select></Field>
          </div>
        </FormDialog>
      )}
      {open && (
        <RecordDialog title={`Form 27D ${open.certificate_number}`} subtitle={`${open.party_name || open.certificate_data?.collectee?.name} · ${open.quarter} ${open.financial_year}`} onClose={() => setOpen(null)}
          fields={[['Collector', open.certificate_data?.collector_details?.name], ['TAN', open.certificate_data?.collector_details?.tan || 'Not set'], ['Collectee PAN', open.certificate_data?.collectee?.pan], ['Section', open.certificate_data?.section], ['Total received', inr(open.total_receipt)], ['Total TCS', inr(open.total_tcs)]]}
          actions={<button type="button" className="pulse-btn-primary" onClick={() => printCertificate('27D', open)}><Printer size={14} /> Print</button>} />
      )}
    </>
  );
}

export default function TCSManagement() {
  const { hasPermission, role } = useAuth();
  const can = (a) => role === 'super_admin' || role === 'admin' || (typeof hasPermission === 'function' ? hasPermission('finance', a) : true);
  const fy = useTaxFY();
  const [tab, setTab] = useState('collections');
  const [sections, setSections] = useState({});
  const [collectees, setCollectees] = useState([]);
  const [customers, setCustomers] = useState([]);
  const loadCollectees = useCallback(() => api.get('/tcs/collectees').then(r => setCollectees(Array.isArray(r.data) ? r.data : [])).catch(() => setCollectees([])), []);
  useEffect(() => {
    api.get('/tcs/sections').then(r => setSections(r.data && !Array.isArray(r.data) ? r.data : {})).catch(() => {});
    api.get('/finance/parties', { params: { party_type: 'Customer' } }).then(r => setCustomers(Array.isArray(r.data) ? r.data : [])).catch(() => setCustomers([]));
    loadCollectees();
  }, [loadCollectees]);
  const TABS = useMemo(() => [
    { id: 'collections', label: 'Collections', icon: ListChecks },
    { id: 'collectees', label: 'Collectees', icon: Users, count: collectees.length },
    { id: 'quarterly', label: 'Quarterly return (27EQ)', icon: FileText },
    { id: 'form27d', label: 'Form 27D', icon: BadgeCheck },
  ], [collectees.length]);
  return (
    <div className="tax-root">
      <div className="tax-toolbar">
        <SubTabs tabs={TABS} active={tab} onChange={setTab} />
        <span className="tax-spacer" />
        <FYSelector compact />
      </div>
      {tab === 'collections' && <CollectionsTab fy={fy} collectees={collectees} can={can} reloadCollectees={loadCollectees} />}
      {tab === 'collectees' && <CollecteesTab fy={fy} sections={sections} customers={customers} can={can} onChanged={loadCollectees} />}
      {tab === 'quarterly' && <Quarterly27EQ fy={fy} />}
      {tab === 'form27d' && <Form27DTab fy={fy} collectees={collectees} can={can} />}
    </div>
  );
}
