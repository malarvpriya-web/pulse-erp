// Finance → Tax & Compliance → GST (rebuilt 1 Dec 26).
//
// What changed: the hero and the hand-rolled indigo tabs are gone (the hub owns
// the page chrome); the "TDS Calculator" sub-tab is gone (it duplicated the
// TDS tab with a third, different formula); GSTR-1 now carries B2C, credit
// notes and the HSN summary; GSTR-3B carries RCM, credit/debit notes and the
// same Section 49 set-off as its CSV; ITC ledger, RCM self-invoices and GSTR-9
// — endpoints that existed with no screen — have tabs; a filed return can be
// reopened; nil return needs an empty period and a confirmation.
import { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Download, RefreshCw, AlertCircle, CheckCircle, FileSpreadsheet, Printer, FileText, Receipt,
  BookOpen, Repeat, CalendarRange, Search, RotateCcw, Landmark,
} from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { useAuth } from '@/context/AuthContext';
import FYSelector from '@/components/core/FYSelector';
import { RecordDialog, rowOpen } from '@/components/pulse-ui';
import Gstr2bPanel from '../components/Gstr2bPanel';
import {
  inr, fmtDate, errText, useTaxFY, SubTabs, Kpi, Card, Badge, Note, FormDialog, Field,
  downloadCsv, downloadBlob, printHtml, escapeHtml, sumBy, localDate,
} from '../components/tax/taxUi';

const FILING = {
  draft:     { label: 'Not filed', tone: 'muted' },
  submitted: { label: 'Submitted', tone: 'warning' },
  filed:     { label: 'Filed',     tone: 'success' },
  nil_filed: { label: 'Nil return', tone: 'info' },
};

function periodLabel(p) {
  if (!/^\d{6}$/.test(p || '')) return p || '';
  return new Date(Number(p.slice(2)), Number(p.slice(0, 2)) - 1, 1).toLocaleString('en-IN', { month: 'long', year: 'numeric' });
}

/** Filing status for one period + return, with mark-filed / nil / reopen. */
function useFiling(period, type) {
  const [state, setState] = useState({ status: 'draft' });
  const load = useCallback(async () => {
    if (!period) return;
    try { const r = await api.get('/gst/filing-status', { params: { period, type } }); setState(r.data && r.data.status ? r.data : { status: 'draft' }); }
    catch { setState({ status: 'draft' }); }
  }, [period, type]);
  useEffect(() => { load(); }, [load]);
  return [state, load];
}

function FilingActions({ period, type, filing, reload, hasData, isEmpty, canEdit }) {
  const toast = useToast();
  const [dlg, setDlg] = useState(null); // 'filed' | 'nil' | 'reopen'
  const [form, setForm] = useState({ reference_no: '', filed_at: localDate() });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const filed = ['filed', 'nil_filed'].includes(filing.status);
  const label = type === 'gstr1' ? 'GSTR-1' : 'GSTR-3B';
  const submit = async (status) => {
    setBusy(true); setErr('');
    try {
      await api.post('/gst/filing-status', {
        period, return_type: type, status,
        reference_no: status === 'filed' ? form.reference_no : null,
        filed_at: status === 'draft' ? null : form.filed_at,
      });
      toast.success(status === 'draft' ? `${label} reopened` : `${label} marked ${status === 'nil_filed' ? 'nil-filed' : 'filed'}`);
      setDlg(null); reload();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  if (!canEdit) return null;
  return (
    <>
      {!filed && hasData && !isEmpty && <button type="button" className="pulse-btn-primary" onClick={() => { setErr(''); setDlg('filed'); }}><CheckCircle size={14} /> Mark as filed</button>}
      {!filed && isEmpty && <button type="button" className="pulse-btn-secondary" onClick={() => { setErr(''); setDlg('nil'); }}>File nil return</button>}
      {filed && <button type="button" className="pulse-btn-secondary" onClick={() => { setErr(''); setDlg('reopen'); }}><RotateCcw size={14} /> Reopen</button>}
      {dlg === 'filed' && (
        <FormDialog title={`Mark ${label} filed — ${periodLabel(period)}`} subtitle="Record what the GST portal returned after you filed." onClose={() => setDlg(null)}
          onSubmit={() => submit('filed')} submitLabel="Mark filed" busy={busy} error={err} width={460}>
          <div className="tax-form">
            <Field label="ARN / acknowledgement number" span><input className="tax-input" required value={form.reference_no} onChange={e => setForm(f => ({ ...f, reference_no: e.target.value.toUpperCase() }))} placeholder="AA3311260012345" /></Field>
            <Field label="Filed on" span><input className="tax-input" type="date" required max={localDate()} value={form.filed_at} onChange={e => setForm(f => ({ ...f, filed_at: e.target.value }))} /></Field>
          </div>
        </FormDialog>
      )}
      {dlg === 'nil' && (
        <FormDialog title={`File nil ${label} — ${periodLabel(period)}`} onClose={() => setDlg(null)} onSubmit={() => submit('nil_filed')} submitLabel="Record nil return" busy={busy} error={err} width={460}>
          <Note>Pulse has no documents for this period. Record a nil return only after filing it on the GST portal.</Note>
          <div className="tax-form" style={{ marginTop: 12 }}>
            <Field label="Filed on" span><input className="tax-input" type="date" max={localDate()} value={form.filed_at} onChange={e => setForm(f => ({ ...f, filed_at: e.target.value }))} /></Field>
          </div>
        </FormDialog>
      )}
      {dlg === 'reopen' && (
        <FormDialog title={`Reopen ${label} — ${periodLabel(period)}?`} onClose={() => setDlg(null)} onSubmit={() => submit('draft')} submitLabel="Reopen" busy={busy} error={err} width={460}>
          <Note>Use this only if the status was recorded by mistake. A return filed on the portal is corrected through the next period&apos;s return or an amendment, not here.</Note>
        </FormDialog>
      )}
    </>
  );
}

function PeriodPicker({ period, setPeriod, periods }) {
  return (
    <select className="tax-select" value={period} onChange={e => setPeriod(e.target.value)} aria-label="Tax period">
      {periods.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
    </select>
  );
}

// ── GSTR-1 ────────────────────────────────────────────────────────────────────
function GSTR1Tab({ period, setPeriod, periods, company, canEdit }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [view, setView] = useState('b2b');
  const [q, setQ] = useState('');
  const [openRow, setOpenRow] = useState(null);
  const [filing, reloadFiling] = useFiling(period, 'gstr1');

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try { const r = await api.get('/gst/gstr1', { params: { period } }); setData(r.data); }
    catch (e) { setError(errText(e, 'Could not load GSTR-1')); setData(null); }
    finally { setLoading(false); }
  }, [period]);
  useEffect(() => { load(); }, [load]);

  const s = data?.summary ?? {};
  const lists = { b2b: data?.b2b ?? [], b2c: data?.b2c ?? [], cdn: data?.credit_notes ?? [], hsn: data?.hsn ?? [] };
  const isEmpty = !!data && !(s.b2b_invoices || s.b2c_invoices || s.credit_notes);
  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    const list = lists[view] || [];
    if (!t) return list;
    return list.filter(r => [r.invoice_number, r.note_number, r.party_name, r.party_gstin, r.hsn_sac].some(v => String(v || '').toLowerCase().includes(t)));
  }, [data, view, q]); // eslint-disable-line react-hooks/exhaustive-deps

  const exportJSON = () => {
    if (!data) return;
    downloadBlob(`GSTR1_${period}.json`, new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  };
  const exportCSV = async () => {
    try {
      const r = await api.get('/gst/gstr1/export', { params: { period }, responseType: 'blob' });
      downloadBlob(`GSTR1_${period}.csv`, r.data);
    } catch (e) { toast.error(errText(e, 'CSV export failed')); }
  };
  const exportPDF = () => {
    const tr = (cells) => `<tr>${cells.map(([v, num]) => `<td${num ? ' class="num"' : ''}>${escapeHtml(v)}</td>`).join('')}</tr>`;
    const inv = (list) => list.length ? list.map(r => tr([[r.invoice_number], [r.party_name || ''], [r.party_gstin || '—'], [fmtDate(String(r.invoice_date).slice(0, 10))], [inr(r.taxable_value), 1], [inr(r.igst), 1], [inr(r.cgst), 1], [inr(r.sgst), 1], [inr(r.total_amount), 1]])).join('') : '<tr><td colspan="9" class="muted">None</td></tr>';
    const head = '<tr><th>Invoice</th><th>Party</th><th>GSTIN</th><th>Date</th><th class="num">Taxable</th><th class="num">IGST</th><th class="num">CGST</th><th class="num">SGST</th><th class="num">Total</th></tr>';
    const ok = printHtml(`GSTR-1 ${periodLabel(period)}`, `
      <h2>GSTR-1 — ${escapeHtml(periodLabel(period))}</h2>
      <div class="muted">${escapeHtml(company?.name || '')}${company?.gstin ? ` · GSTIN ${escapeHtml(company.gstin)}` : ' · GSTIN not set'} · Status: ${escapeHtml(FILING[filing.status]?.label || filing.status)}${filing.reference_no ? ` · ARN ${escapeHtml(filing.reference_no)}` : ''}</div>
      <div class="kv"><span>B2B invoices</span><b>${escapeHtml(s.b2b_invoices ?? 0)}</b><span>B2C invoices</span><b>${escapeHtml(s.b2c_invoices ?? 0)}</b><span>Credit notes</span><b>${escapeHtml(s.credit_notes ?? 0)}</b><span>Taxable value</span><b>${escapeHtml(inr(s.total_taxable_value))}</b><span>Tax (IGST + CGST + SGST)</span><b>${escapeHtml(inr((s.total_igst || 0) + (s.total_cgst || 0) + (s.total_sgst || 0)))}</b></div>
      <h3>B2B</h3><table><thead>${head}</thead><tbody>${inv(lists.b2b)}</tbody></table>
      <h3>B2C</h3><table><thead>${head}</thead><tbody>${inv(lists.b2c)}</tbody></table>
      <h3>Credit notes</h3><table><thead><tr><th>Note</th><th>Party</th><th>GSTIN</th><th>Against</th><th class="num">Taxable</th><th class="num">Tax</th></tr></thead><tbody>${lists.cdn.length ? lists.cdn.map(r => tr([[r.note_number], [r.party_name || ''], [r.party_gstin || '—'], [r.original_invoice || '—'], [inr(r.taxable_value), 1], [inr(r.igst + r.cgst + r.sgst), 1]])).join('') : '<tr><td colspan="6" class="muted">None</td></tr>'}</tbody></table>
      <h3>HSN summary</h3><table><thead><tr><th>HSN/SAC</th><th class="num">Rate</th><th class="num">Invoices</th><th class="num">Taxable</th><th class="num">Tax</th></tr></thead><tbody>${lists.hsn.map(h => tr([[h.hsn_sac], [`${h.gst_rate}%`, 1], [h.invoices, 1], [inr(h.taxable_value), 1], [inr(h.igst + h.cgst + h.sgst), 1]])).join('') || '<tr><td colspan="5" class="muted">None</td></tr>'}</tbody></table>`);
    if (!ok) toast.error('Allow pop-ups to print.');
  };

  const filed = ['filed', 'nil_filed'].includes(filing.status);
  const invCols = (
    <tr><th>Invoice</th><th>Date</th><th>Party</th><th>GSTIN</th><th className="num">Taxable</th><th className="num">IGST</th><th className="num">CGST</th><th className="num">SGST</th><th className="num">Total</th></tr>
  );
  return (
    <>
      <div className="tax-toolbar">
        <PeriodPicker period={period} setPeriod={setPeriod} periods={periods} />
        <Badge tone={FILING[filing.status]?.tone}>{FILING[filing.status]?.label || filing.status}</Badge>
        {filing.reference_no && <span className="tax-card-sub">ARN {filing.reference_no} · {fmtDate(String(filing.filed_at || '').slice(0, 10))}</span>}
        <span className="tax-spacer" />
        <button type="button" className="pulse-btn-secondary" onClick={load} disabled={loading}><RefreshCw size={14} /> Refresh</button>
        <button type="button" className="pulse-btn-secondary" onClick={exportJSON} disabled={!data}><Download size={14} />JSON</button>
        <button type="button" className="pulse-btn-secondary" onClick={exportCSV} disabled={!data}><FileSpreadsheet size={14} /> CSV</button>
        <button type="button" className="pulse-btn-secondary" onClick={exportPDF} disabled={!data}><Printer size={14} /> Print</button>
        <FilingActions period={period} type="gstr1" filing={filing} reload={reloadFiling} hasData={!!data} isEmpty={isEmpty} canEdit={canEdit} />
      </div>

      {error && <Note tone="danger" icon={AlertCircle}>{error}</Note>}
      {filed && <Note tone="success" icon={CheckCircle}>This return is recorded as filed. Figures below are what Pulse holds now — if they changed after filing, correct them in the next return.</Note>}
      {!!s.missing_hsn && <Note icon={AlertCircle}>{s.missing_hsn} invoice(s) have no HSN/SAC code — the HSN summary is mandatory in GSTR-1. Add it on the invoice.</Note>}

      <div className="tax-kpis">
        <Kpi label="B2B invoices" value={s.b2b_invoices ?? 0} onClick={() => setView('b2b')} />
        <Kpi label="B2C invoices" value={s.b2c_invoices ?? 0} onClick={() => setView('b2c')} />
        <Kpi label="Credit notes" value={s.credit_notes ?? 0} sub={s.credit_note_tax ? `${inr(s.credit_note_tax)} tax` : undefined} onClick={() => setView('cdn')} />
        <Kpi label="Taxable value" value={inr(s.total_taxable_value)} tone="primary" />
        <Kpi label="IGST" value={inr(s.total_igst)} />
        <Kpi label="CGST + SGST" value={inr((s.total_cgst ?? 0) + (s.total_sgst ?? 0))} />
      </div>

      <Card title={`GSTR-1 — ${periodLabel(period)}`} sub="Approved (non-draft) sales invoices and issued credit notes dated in the month" flush
        right={(
          <div className="tax-toolbar">
            <SubTabs active={view} onChange={setView} tabs={[
              { id: 'b2b', label: 'B2B', count: lists.b2b.length }, { id: 'b2c', label: 'B2C', count: lists.b2c.length },
              { id: 'cdn', label: 'Credit notes', count: lists.cdn.length }, { id: 'hsn', label: 'HSN summary', count: lists.hsn.length },
            ]} />
            <div style={{ position: 'relative' }}>
              <Search size={14} style={{ position: 'absolute', left: 9, top: 10, color: '#9ca3af' }} />
              <input className="tax-input tax-search" style={{ paddingLeft: 28 }} placeholder="Search number, party, GSTIN…" value={q} onChange={e => setQ(e.target.value)} />
            </div>
          </div>
        )}>
        <table className="tax-table">
          <thead>
            {view === 'hsn' ? <tr><th>HSN / SAC</th><th className="num">Rate</th><th className="num">Invoices</th><th className="num">Taxable</th><th className="num">IGST</th><th className="num">CGST</th><th className="num">SGST</th></tr>
              : view === 'cdn' ? <tr><th>Note</th><th>Date</th><th>Party</th><th>GSTIN</th><th>Against invoice</th><th className="num">Taxable</th><th className="num">Tax</th><th className="num">Total</th></tr>
              : invCols}
          </thead>
          <tbody>
            {loading ? <tr><td colSpan={9} className="tax-empty">Loading…</td></tr>
              : rows.length === 0 ? <tr><td colSpan={9} className="tax-empty">{q ? 'Nothing matches the search.' : `No ${view === 'hsn' ? 'HSN rows' : view === 'cdn' ? 'credit notes' : `${view.toUpperCase()} invoices`} in ${periodLabel(period)}.`}</td></tr>
              : view === 'hsn' ? rows.map(h => (
                <tr key={`${h.hsn_sac}-${h.gst_rate}`}><td className="tax-mono">{h.hsn_sac}</td><td className="num">{h.gst_rate}%</td><td className="num">{h.invoices}</td><td className="num">{inr(h.taxable_value)}</td><td className="num">{inr(h.igst)}</td><td className="num">{inr(h.cgst)}</td><td className="num">{inr(h.sgst)}</td></tr>
              ))
              : view === 'cdn' ? rows.map(r => (
                <tr key={r.id} {...rowOpen(() => setOpenRow({ kind: 'cdn', r }))}><td className="tax-link">{r.note_number}</td><td>{fmtDate(String(r.note_date).slice(0, 10))}</td><td>{r.party_name || '—'}</td><td className="tax-mono">{r.party_gstin || '—'}</td><td>{r.original_invoice || '—'}</td><td className="num">{inr(r.taxable_value)}</td><td className="num">{inr(r.igst + r.cgst + r.sgst)}</td><td className="num">{inr(r.total_amount)}</td></tr>
              ))
              : rows.map(r => (
                <tr key={r.id} {...rowOpen(() => setOpenRow({ kind: 'inv', r }))}><td className="tax-link">{r.invoice_number}</td><td>{fmtDate(String(r.invoice_date).slice(0, 10))}</td><td>{r.party_name || '—'}</td><td className="tax-mono">{r.party_gstin || '—'}</td><td className="num">{inr(r.taxable_value)}</td><td className="num">{inr(r.igst)}</td><td className="num">{inr(r.cgst)}</td><td className="num">{inr(r.sgst)}</td><td className="num"><b>{inr(r.total_amount)}</b></td></tr>
              ))}
          </tbody>
        </table>
      </Card>
      {openRow && (
        <RecordDialog title={openRow.kind === 'cdn' ? `Credit note ${openRow.r.note_number}` : `Invoice ${openRow.r.invoice_number}`} onClose={() => setOpenRow(null)}
          fields={openRow.kind === 'cdn'
            ? [['Party', openRow.r.party_name], ['GSTIN', openRow.r.party_gstin || 'Unregistered'], ['Date', fmtDate(String(openRow.r.note_date).slice(0, 10))], ['Reason', openRow.r.reason], ['Against invoice', openRow.r.original_invoice], ['Taxable', inr(openRow.r.taxable_value)], ['IGST', inr(openRow.r.igst)], ['CGST', inr(openRow.r.cgst)], ['SGST', inr(openRow.r.sgst)], ['Total', inr(openRow.r.total_amount)]]
            : [['Party', openRow.r.party_name], ['GSTIN', openRow.r.party_gstin || 'Unregistered (B2C)'], ['Place of supply', openRow.r.party_state], ['Date', fmtDate(String(openRow.r.invoice_date).slice(0, 10))], ['Status', openRow.r.status], ['HSN / SAC', openRow.r.hsn_sac], ['GST rate', `${openRow.r.gst_rate}%`], ['Taxable', inr(openRow.r.taxable_value)], ['IGST', inr(openRow.r.igst)], ['CGST', inr(openRow.r.cgst)], ['SGST', inr(openRow.r.sgst)], ['Total', inr(openRow.r.total_amount)], ['IRN', openRow.r.irn || 'Not generated']]}
        />
      )}
    </>
  );
}

// ── GSTR-3B ───────────────────────────────────────────────────────────────────
function GSTR3BTab({ period, setPeriod, periods, canEdit }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [filing, reloadFiling] = useFiling(period, 'gstr3b');
  const [g1] = useFiling(period, 'gstr1');

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try { const r = await api.get('/gst/gstr3b', { params: { period } }); setData(r.data); }
    catch (e) { setError(errText(e, 'Could not compute GSTR-3B')); setData(null); }
    finally { setLoading(false); }
  }, [period]);
  useEffect(() => { load(); }, [load]);

  const exportCSV = async () => {
    try { const r = await api.get('/gst/gstr3b/export', { params: { period }, responseType: 'blob' }); downloadBlob(`GSTR3B_${period}.csv`, r.data); }
    catch (e) { toast.error(errText(e, 'CSV export failed')); }
  };
  const d = data || {};
  const isEmpty = !!data && !((d.sales_before_notes?.docs || 0) + (d.itc_gross?.docs || 0) + (d.rcm_inward?.docs || 0));
  const row = (code, label, o = {}, bold) => {
    const total = (Number(o.igst) || 0) + (Number(o.cgst) || 0) + (Number(o.sgst) || 0);
    return (
      <tr key={code} style={bold ? { fontWeight: 700 } : undefined}>
        <td className="tax-mono">{code}</td><td>{label}</td>
        <td className="num">{o.taxable_value === undefined ? '' : inr(o.taxable_value)}</td>
        <td className="num">{inr(o.igst)}</td><td className="num">{inr(o.cgst)}</td><td className="num">{inr(o.sgst)}</td><td className="num">{inr(total)}</td>
      </tr>
    );
  };
  const itcOther = d.itc_gross ? { igst: d.itc_gross.igst - d.rcm_inward.igst, cgst: d.itc_gross.cgst - d.rcm_inward.cgst, sgst: d.itc_gross.sgst - d.rcm_inward.sgst } : {};
  return (
    <>
      <div className="tax-toolbar">
        <PeriodPicker period={period} setPeriod={setPeriod} periods={periods} />
        <Badge tone={FILING[filing.status]?.tone}>{FILING[filing.status]?.label || filing.status}</Badge>
        {filing.reference_no && <span className="tax-card-sub">ARN {filing.reference_no} · {fmtDate(String(filing.filed_at || '').slice(0, 10))}</span>}
        <span className="tax-spacer" />
        <button type="button" className="pulse-btn-secondary" onClick={load} disabled={loading}><RefreshCw size={14} /> Recompute</button>
        <button type="button" className="pulse-btn-secondary" onClick={exportCSV} disabled={!data}><FileSpreadsheet size={14} /> CSV</button>
        <FilingActions period={period} type="gstr3b" filing={filing} reload={reloadFiling} hasData={!!data} isEmpty={isEmpty} canEdit={canEdit} />
      </div>
      {error && <Note tone="danger" icon={AlertCircle}>{error}</Note>}
      {!['filed', 'nil_filed'].includes(g1.status) && !['filed', 'nil_filed'].includes(filing.status) && (
        <Note icon={AlertCircle}>GSTR-1 for {periodLabel(period)} is not marked filed yet. File GSTR-1 first so your buyers see the invoices in their 2B.</Note>
      )}
      {loading && !data && <Card><div className="tax-empty">Computing…</div></Card>}
      {data && (
        <>
          <div className="tax-kpis">
            <Kpi label="Output tax (3.1a)" value={inr(d.outward_supplies?.total_tax)} sub={d.credit_notes?.docs ? `after ${d.credit_notes.docs} credit note(s)` : undefined} />
            <Kpi label="RCM tax (3.1d)" value={inr(d.rcm_inward?.total_tax)} sub="paid in cash" />
            <Kpi label="Net ITC (4C)" value={inr(d.itc_available?.total_itc)} tone="success" />
            <Kpi label="Tax payable (6.1)" value={inr(d.net_tax_payable)} tone={d.net_tax_payable > 0 ? 'danger' : 'success'} sub="after Section 49 set-off" />
          </div>
          <Card title={`GSTR-3B — ${periodLabel(period)}`} sub="Same figures as the CSV export" flush>
            <table className="tax-table">
              <thead><tr><th>Table</th><th>Description</th><th className="num">Taxable</th><th className="num">IGST</th><th className="num">CGST</th><th className="num">SGST</th><th className="num">Total tax</th></tr></thead>
              <tbody>
                {row('3.1(a)', `Outward taxable supplies (${d.sales_before_notes?.docs || 0} invoice(s), net of credit notes)`, d.outward_supplies, true)}
                {row('3.1(d)', `Inward supplies under reverse charge (${d.rcm_inward?.docs || 0} self-invoice(s))`, d.rcm_inward)}
                {row('4(A)(3)', 'ITC — reverse charge', { igst: d.rcm_inward?.igst, cgst: d.rcm_inward?.cgst, sgst: d.rcm_inward?.sgst })}
                {row('4(A)(5)', `ITC — all other (${d.itc_gross?.docs || 0} bill(s))`, itcOther)}
                {row('4(B)(2)', `ITC reversed — debit notes (${d.itc_reversed?.docs || 0})`, d.itc_reversed)}
                {row('4(C)', 'Net ITC available', d.itc_available, true)}
                {row('6.1', 'Tax payable (cash) after set-off, including RCM', { igst: d.igst_payable, cgst: d.cgst_payable, sgst: d.sgst_payable }, true)}
              </tbody>
            </table>
          </Card>
          {d.itc_carried_forward && sumBy(Object.values(d.itc_carried_forward), x => x) > 0 && (
            <Note tone="success">Unused credit carried to next month: IGST {inr(d.itc_carried_forward.igst)} · CGST {inr(d.itc_carried_forward.cgst)} · SGST {inr(d.itc_carried_forward.sgst)}.</Note>
          )}
          <Note icon={AlertCircle}>Input credit here is every approved purchase bill of the month. Claim only what is in your GSTR-2B — check it on the GSTR-2B Match tab before filing.</Note>
        </>
      )}
    </>
  );
}

// ── ITC ledger ────────────────────────────────────────────────────────────────
function ItcLedgerTab({ fy }) {
  const toast = useToast();
  const [range, setRange] = useState({ from: `${fy.start}-04-01`, to: `${fy.start + 1}-03-31` });
  const [type, setType] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => { setRange({ from: `${fy.start}-04-01`, to: `${fy.start + 1}-03-31` }); }, [fy.start]);
  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/gst/itc-ledger', { params: { from_date: range.from, to_date: range.to } }); setData(r.data); }
    catch (e) { toast.error(errText(e, 'Could not load the ITC ledger')); setData(null); }
    finally { setLoading(false); }
  }, [range.from, range.to]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  const rows = (data?.ledger || []).filter(r => !type || r.itc_type === type);
  const claimed = sumBy(rows, 'itc_claimed'), used = sumBy(rows, 'itc_utilized');
  return (
    <>
      <div className="tax-toolbar">
        <label className="tax-card-sub">From <input className="tax-input" type="date" value={range.from} onChange={e => setRange(r => ({ ...r, from: e.target.value }))} /></label>
        <label className="tax-card-sub">To <input className="tax-input" type="date" value={range.to} onChange={e => setRange(r => ({ ...r, to: e.target.value }))} /></label>
        <select className="tax-select" value={type} onChange={e => setType(e.target.value)} aria-label="Credit type">
          <option value="">All credit</option><option value="IGST ITC">IGST</option><option value="CGST ITC">CGST</option><option value="SGST ITC">SGST</option>
        </select>
        <span className="tax-spacer" />
        <button type="button" className="pulse-btn-secondary" disabled={!rows.length} onClick={() => downloadCsv(`ITC_ledger_${range.from}_${range.to}.csv`, [
          ['Date', r => String(r.date).slice(0, 10)], ['Voucher', r => r.entry_number], ['Narration', r => r.description], ['Credit', r => r.itc_type],
          ['Claimed', r => r.itc_claimed], ['Used / reversed', r => r.itc_utilized], ['Source', r => r.reference_type]], rows)}><FileSpreadsheet size={14} /> CSV</button>
      </div>
      <div className="tax-kpis">
        <Kpi label="Credit taken" value={inr(claimed)} tone="success" />
        <Kpi label="Used / reversed" value={inr(used)} />
        <Kpi label="Balance" value={inr(claimed - used)} tone="primary" />
      </div>
      <Card title="Input tax credit ledger" sub="Posted journal lines on 1020 CGST / 1021 SGST / 1022 IGST input accounts" flush>
        <table className="tax-table">
          <thead><tr><th>Date</th><th>Voucher</th><th>Narration</th><th>Credit</th><th className="num">Taken</th><th className="num">Used / reversed</th><th>Source</th></tr></thead>
          <tbody>
            {loading ? <tr><td colSpan={7} className="tax-empty">Loading…</td></tr>
              : rows.length === 0 ? <tr><td colSpan={7} className="tax-empty">No input credit posted in this range. Credit is taken when a purchase bill with GST is approved.</td></tr>
              : rows.map((r, i) => (
                <tr key={`${r.entry_number}-${i}`}><td>{fmtDate(String(r.date).slice(0, 10))}</td><td className="tax-mono">{r.entry_number}</td><td>{r.description}</td><td>{r.itc_type}</td><td className="num">{inr(r.itc_claimed)}</td><td className="num">{inr(r.itc_utilized)}</td><td>{r.reference_type || '—'}</td></tr>
              ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}

// ── RCM self-invoices ─────────────────────────────────────────────────────────
function RcmTab({ canAdd }) {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState('true');
  const [dlg, setDlg] = useState(null);
  const [form, setForm] = useState({ invoice_date: localDate(), gst_rate: '18', supply_type: 'intrastate' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/gst/rcm/bills', { params: { pending_only: pending } }); setRows(Array.isArray(r.data) ? r.data : []); }
    catch (e) { toast.error(errText(e, 'Could not load RCM bills')); }
    finally { setLoading(false); }
  }, [pending]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  const generate = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api.post('/gst/rcm/self-invoice', { bill_id: dlg.id, ...form });
      toast.success(r.data?.message || 'Self-invoice generated'); setDlg(null); load();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <>
      <div className="tax-toolbar">
        <SubTabs active={pending} onChange={setPending} tabs={[{ id: 'true', label: 'Waiting for self-invoice' }, { id: 'false', label: 'All RCM bills' }]} />
        <span className="tax-spacer" />
        <button type="button" className="pulse-btn-secondary" onClick={load}><RefreshCw size={14} /> Refresh</button>
      </div>
      <Note icon={AlertCircle}>Purchases from unregistered suppliers or notified services (legal fees, GTA…) are taxed in your hands. Flag the bill as RCM in Payables, then raise the self-invoice here — it posts the GST payable and the matching input credit, and feeds GSTR-3B tables 3.1(d) and 4(A)(3).</Note>
      <Card title="Reverse-charge bills" flush>
        <table className="tax-table">
          <thead><tr><th>Bill</th><th>Date</th><th>Supplier</th><th>GSTIN</th><th className="num">Taxable</th><th>Self-invoice</th><th className="num">RCM tax</th><th /></tr></thead>
          <tbody>
            {loading ? <tr><td colSpan={8} className="tax-empty">Loading…</td></tr>
              : rows.length === 0 ? <tr><td colSpan={8} className="tax-empty">{pending === 'true' ? 'No RCM bill is waiting for a self-invoice.' : 'No bills are flagged as reverse charge.'}</td></tr>
              : rows.map(r => (
                <tr key={r.id}>
                  <td className="tax-mono">{r.bill_number}</td><td>{fmtDate(String(r.bill_date).slice(0, 10))}</td><td>{r.party_name || '—'}</td><td className="tax-mono">{r.supplier_gstin || 'Unregistered'}</td>
                  <td className="num">{inr(r.taxable_value)}</td><td>{r.self_invoice_number || <Badge tone="warning">Pending</Badge>}</td><td className="num">{r.rcm_tax ? inr(r.rcm_tax) : '—'}</td>
                  <td className="tax-actions">{!r.rcm_self_invoice_id && canAdd && <button type="button" className="pulse-btn-primary" onClick={() => { setErr(''); setDlg(r); }}>Raise self-invoice</button>}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </Card>
      {dlg && (
        <FormDialog title={`Self-invoice for ${dlg.bill_number}`} subtitle={`${dlg.party_name || 'Supplier'} · taxable ${inr(dlg.taxable_value)}`} onClose={() => setDlg(null)} onSubmit={generate} submitLabel="Generate and post" busy={busy} error={err} width={520}>
          <div className="tax-form">
            <Field label="Self-invoice date"><input className="tax-input" type="date" required max={localDate()} value={form.invoice_date} onChange={e => setForm(f => ({ ...f, invoice_date: e.target.value }))} /></Field>
            <Field label="GST rate"><select className="tax-select" value={form.gst_rate} onChange={e => setForm(f => ({ ...f, gst_rate: e.target.value }))}>{[5, 12, 18, 28].map(x => <option key={x} value={x}>{x}%</option>)}</select></Field>
            <Field label="Supply" span><select className="tax-select" value={form.supply_type} onChange={e => setForm(f => ({ ...f, supply_type: e.target.value }))}><option value="intrastate">Within the state (CGST + SGST)</option><option value="interstate">Inter-state (IGST)</option></select></Field>
          </div>
        </FormDialog>
      )}
    </>
  );
}

// ── GSTR-9 ────────────────────────────────────────────────────────────────────
function Gstr9Tab({ fy }) {
  const toast = useToast();
  const [d, setD] = useState(null);
  useEffect(() => {
    let live = true;
    api.get('/gst/gstr9', { params: { financial_year: fy.start } })
      .then(r => { if (live) setD(r.data); })
      .catch(e => { if (live) { setD(null); toast.error(errText(e, 'Could not load GSTR-9')); } });
    return () => { live = false; };
  }, [fy.start]); // eslint-disable-line react-hooks/exhaustive-deps
  const o = d?.outward_supplies || {}, i = d?.inward_supplies || {};
  const tax = x => (Number(x.igst) || 0) + (Number(x.cgst) || 0) + (Number(x.sgst) || 0);
  return (
    <>
      <div className="tax-kpis">
        <Kpi label="Outward taxable value" value={inr(o.taxable_value)} />
        <Kpi label="Output tax" value={inr(tax(o))} />
        <Kpi label="Inward taxable value" value={inr(i.taxable_value)} />
        <Kpi label="ITC in the books" value={inr(d?.itc_claimed)} tone="success" />
      </div>
      <Card title={`GSTR-9 annual summary — ${fy.label}`} sub="Approved invoices and bills of the year; ITC from the posted input-tax accounts" flush>
        <table className="tax-table">
          <thead><tr><th>Part</th><th className="num">Taxable</th><th className="num">IGST</th><th className="num">CGST</th><th className="num">SGST</th><th className="num">Total value</th></tr></thead>
          <tbody>
            <tr><td>Part II — outward supplies (Table 4)</td><td className="num">{inr(o.taxable_value)}</td><td className="num">{inr(o.igst)}</td><td className="num">{inr(o.cgst)}</td><td className="num">{inr(o.sgst)}</td><td className="num">{inr(o.total_value)}</td></tr>
            <tr><td>Part III — inward supplies (Table 6)</td><td className="num">{inr(i.taxable_value)}</td><td className="num">{inr(i.igst)}</td><td className="num">{inr(i.cgst)}</td><td className="num">{inr(i.sgst)}</td><td className="num">{inr(i.total_value)}</td></tr>
          </tbody>
        </table>
      </Card>
      <Note icon={AlertCircle}>GSTR-9 is due by 31 December after the year. Reconcile these totals with the twelve GSTR-1 / GSTR-3B returns filed and with your CA before filing.</Note>
    </>
  );
}

// ── GST payments (2 Dec 26) ───────────────────────────────────────────────────
// Each ended month: liability (GSTR-3B), input credit set off, cash to pay. The
// cash needs a super-admin-approved Daily Payment Request line for the month;
// recording the payment posts one journal (payable cleared, credit used, bank).
const HEADS = [['igst', 'IGST'], ['cgst', 'CGST'], ['sgst', 'SGST']];
function GstPaymentsTab({ canPay, canCancel }) {
  const toast = useToast();
  const navigate = useNavigate();
  const [rows, setRows] = useState(null);
  const [banks, setBanks] = useState([]);
  const [dlg, setDlg] = useState(null);       // { kind: 'pay' | 'cancel', row }
  const [form, setForm] = useState({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const load = useCallback(async () => {
    try { setRows((await api.get('/gst/payments', { params: { months: 12 } })).data); }
    catch (e) { toast.error(errText(e, 'Could not load GST payments')); setRows([]); }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  useEffect(() => { api.get('/finance/bank-accounts').then(r => setBanks(Array.isArray(r.data) ? r.data : [])).catch(() => {}); }, []);

  const openPay = (row) => { setErr(''); setForm({ cpin: '', cin: '', paid_on: localDate(), bank_account_id: '', notes: '' }); setDlg({ kind: 'pay', row }); };
  const openCancel = (row) => { setErr(''); setForm({ reason: '' }); setDlg({ kind: 'cancel', row }); };
  const submit = async () => {
    setBusy(true); setErr('');
    try {
      if (dlg.kind === 'pay') {
        await api.post('/gst/payments', { period: dlg.row.period, ...form });
        toast.success(`GST for ${dlg.row.label} recorded and posted`);
      } else {
        await api.post(`/gst/payments/${dlg.row.payment.id}/cancel`, { reason: form.reason });
        toast.success('Payment cancelled — journal reversed, approval given back');
      }
      setDlg(null); load();
    } catch (e) { setErr(errText(e, 'That did not work')); }
    finally { setBusy(false); }
  };

  const unpaid = (rows || []).filter(r => !r.payment && r.cash_total > 0);
  return (
    <>
      <Note>
        GST cash is paid only after the super admin approves it on the{' '}
        <button type="button" className="tax-link" onClick={() => navigate('/PaymentBatch?tab=request')}>Daily Payment Request</button>
        {' '}(type &quot;GST payment&quot;, the month is listed there once it ends). A month fully covered by input credit needs no approval — record it to post the set-off.
      </Note>
      <div className="tax-kpis">
        <Kpi label="Months unpaid" value={unpaid.length} tone={unpaid.length ? 'warning' : 'success'} />
        <Kpi label="Cash still to pay" value={inr(sumBy(unpaid, 'cash_total'))} tone={unpaid.length ? 'warning' : undefined} />
        <Kpi label="Paid (12 months)" value={inr(sumBy((rows || []).filter(r => r.payment), r => r.payment.cash_total))} tone="success" />
      </div>
      <Card title="GST by month" sub="Liability from GSTR-3B (sales net of credit notes + reverse charge), input credit set off in the Section 49 order, and the cash left to pay" flush>
        <table className="tax-table">
          <thead><tr><th>Month</th><th className="num">Liability</th><th className="num">Input credit used</th><th className="num">Cash to pay</th><th>Status</th><th /></tr></thead>
          <tbody>
            {rows === null ? <tr><td colSpan={6} className="tax-empty">Loading…</td></tr>
              : rows.length === 0 ? <tr><td colSpan={6} className="tax-empty">No GST liability in the last 12 months.</td></tr>
              : rows.map(r => (
                <tr key={r.period}>
                  <td><b>{r.label}</b></td>
                  <td className="num">{inr(r.payment ? Number(r.payment.liability_igst) + Number(r.payment.liability_cgst) + Number(r.payment.liability_sgst) : r.liability_total)}</td>
                  <td className="num">{inr(r.payment ? Number(r.payment.itc_igst) + Number(r.payment.itc_cgst) + Number(r.payment.itc_sgst) : r.credit_total)}</td>
                  <td className="num"><b>{inr(r.payment ? r.payment.cash_total : r.cash_total)}</b></td>
                  <td>
                    {r.payment
                      ? <><Badge tone="success">Paid {fmtDate(r.payment.paid_on)}</Badge>{r.payment.cin && <div className="tax-card-sub">CIN <span className="tax-mono">{r.payment.cin}</span></div>}</>
                      : <Badge tone={r.cash_total > 0 ? 'warning' : 'muted'}>{r.cash_total > 0 ? 'Not paid' : 'Set-off only'}</Badge>}
                    {r.cancelled?.length > 0 && <div className="tax-card-sub">{r.cancelled.length} cancelled payment(s)</div>}
                  </td>
                  <td className="num">
                    {!r.payment && canPay && r.ended && <button type="button" className="pulse-btn-primary" onClick={() => openPay(r)}>Record payment</button>}
                    {r.payment && canCancel && <button type="button" className="pulse-btn-secondary" onClick={() => openCancel(r)}>Cancel</button>}
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </Card>

      {dlg?.kind === 'pay' && (
        <FormDialog title={`Record GST payment — ${dlg.row.label}`} subtitle="Pay the challan on the GST portal first, then record it here." onClose={() => setDlg(null)}
          onSubmit={submit} submitLabel="Record and post" busy={busy} error={err} width={600}>
          <table className="tax-table" style={{ marginBottom: 14 }}>
            <thead><tr><th>Head</th><th className="num">Liability</th><th className="num">Credit used</th><th className="num">Cash</th></tr></thead>
            <tbody>
              {HEADS.map(([k, label]) => (
                <tr key={k}><td>{label}</td><td className="num">{inr(dlg.row.liability[k])}</td><td className="num">{inr(dlg.row.credit[k])}</td><td className="num">{inr(dlg.row.cash[k])}</td></tr>
              ))}
              <tr><td><b>Total</b></td><td className="num"><b>{inr(dlg.row.liability_total)}</b></td><td className="num"><b>{inr(dlg.row.credit_total)}</b></td><td className="num"><b>{inr(dlg.row.cash_total)}</b></td></tr>
            </tbody>
          </table>
          {dlg.row.cash_total > 0 ? (
            <div className="tax-form">
              <Field label="CPIN (challan, 14 digits)"><input className="tax-input tax-mono" required maxLength={14} value={form.cpin} onChange={e => setForm(f => ({ ...f, cpin: e.target.value.replace(/\D/g, '') }))} placeholder="26113300012345" /></Field>
              <Field label="CIN (from the bank)"><input className="tax-input tax-mono" required value={form.cin} onChange={e => setForm(f => ({ ...f, cin: e.target.value.toUpperCase() }))} placeholder="HDFC26113300012345" /></Field>
              <Field label="Paid on"><input className="tax-input" type="date" required max={localDate()} value={form.paid_on} onChange={e => setForm(f => ({ ...f, paid_on: e.target.value }))} /></Field>
              <Field label="Paid from"><select className="tax-select" required value={form.bank_account_id} onChange={e => setForm(f => ({ ...f, bank_account_id: e.target.value }))}>
                <option value="">— Bank account —</option>{banks.map(b => <option key={b.id} value={b.id}>{b.account_name}</option>)}</select></Field>
              <Field label="Notes" span><input className="tax-input" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} /></Field>
            </div>
          ) : (
            <div className="tax-form">
              <Note>Input credit covers the whole month — no cash and no approval needed. Recording posts the set-off.</Note>
              <Field label="Set-off date"><input className="tax-input" type="date" required max={localDate()} value={form.paid_on} onChange={e => setForm(f => ({ ...f, paid_on: e.target.value }))} /></Field>
            </div>
          )}
        </FormDialog>
      )}
      {dlg?.kind === 'cancel' && (
        <FormDialog title={`Cancel the GST payment for ${dlg.row.label}?`} subtitle="Posts the opposite journal and gives the payment approval back." onClose={() => setDlg(null)}
          onSubmit={submit} submitLabel="Cancel payment" busy={busy} error={err} width={480}>
          <div className="tax-form">
            <Field label="Reason" span><textarea className="tax-input" rows={3} required value={form.reason} onChange={e => setForm(f => ({ ...f, reason: e.target.value }))} /></Field>
          </div>
        </FormDialog>
      )}
    </>
  );
}

// ── Main ──────────────────────────────────────────────────────────────────────
export default function GSTModule() {
  const navigate = useNavigate();
  const { hasPermission, role } = useAuth();
  const can = (a) => role === 'super_admin' || role === 'admin' || (typeof hasPermission === 'function' ? hasPermission('finance', a) : true);
  const fy = useTaxFY();
  const [tab, setTab] = useState('gstr1');
  const [co, setCo] = useState(null);

  const periods = useMemo(() => fy.months.map(m => {
    const [y, mm] = m.startStr.split('-');
    return { value: `${mm}${y}`, label: m.month };
  }), [fy.months.map(m => m.startStr).join('|')]); // eslint-disable-line react-hooks/exhaustive-deps

  // Default: the last month that has ended, within the selected FY.
  const pickDefault = useCallback(() => {
    const now = new Date();
    const key = (v) => Number(v.slice(2)) * 100 + Number(v.slice(0, 2));
    const lastEnded = now.getFullYear() * 100 + now.getMonth(); // previous month (month index is 0-based)
    const ended = periods.filter(p => key(p.value) <= lastEnded);
    return (ended.length ? ended[ended.length - 1] : periods[0])?.value;
  }, [periods]);
  const [period, setPeriod] = useState(() => pickDefault());
  useEffect(() => { if (!periods.some(p => p.value === period)) setPeriod(pickDefault()); }, [periods]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { api.get('/gst/company-tax-ids').then(r => setCo(r.data && !Array.isArray(r.data) ? r.data : null)).catch(() => setCo(null)); }, []);

  const TABS = [
    { id: 'gstr1', label: 'GSTR-1', icon: FileText },
    { id: 'gstr3b', label: 'GSTR-3B', icon: Receipt },
    { id: 'gstr2b', label: 'GSTR-2B match', icon: Repeat },
    { id: 'itc', label: 'ITC ledger', icon: BookOpen },
    { id: 'rcm', label: 'Reverse charge', icon: RotateCcw },
    { id: 'gstr9', label: 'GSTR-9 annual', icon: CalendarRange },
    { id: 'payments', label: 'Payments', icon: Landmark },
  ];

  return (
    <div className="tax-root">
      <div className="tax-toolbar">
        <SubTabs tabs={TABS} active={tab} onChange={setTab} />
        <span className="tax-spacer" />
        <FYSelector compact />
      </div>
      {co?.gstin ? (
        <div className="tax-card-sub" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <CheckCircle size={14} color="var(--color-success, #15803d)" /> Filing for <b>{co.name}</b> · GSTIN <span className="tax-mono">{co.gstin}</span>
        </div>
      ) : (
        <Note icon={AlertCircle}>
          The company GSTIN is not set. <button type="button" className="tax-link" onClick={() => navigate('/CompanyProfile')}>Add it in Company Profile</button> before filing — the returns and e-invoices carry it.
        </Note>
      )}
      {period && tab === 'gstr1'  && <GSTR1Tab period={period} setPeriod={setPeriod} periods={periods} company={co} canEdit={can('edit')} />}
      {period && tab === 'gstr3b' && <GSTR3BTab period={period} setPeriod={setPeriod} periods={periods} canEdit={can('edit')} />}
      {tab === 'gstr2b' && <Gstr2bPanel />}
      {tab === 'itc'    && <ItcLedgerTab fy={fy} />}
      {tab === 'rcm'    && <RcmTab canAdd={can('add')} />}
      {tab === 'gstr9'  && <Gstr9Tab fy={fy} />}
      {tab === 'payments' && <GstPaymentsTab canPay={can('edit')} canCancel={can('approve')} />}
    </div>
  );
}
