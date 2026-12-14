/**
 * CRM → Opportunities → Proposals (new 8 Dec 26, owner: "make a screen").
 *
 *   Opportunity → Technical proposal → Commercial proposal → Quotation → Sales order
 *
 * Technical proposal: scope, deliverables, exclusions, assumptions — what we
 * will supply. Commercial proposal: the price — cost heads (equipment,
 * installation, civil, commissioning, AMC) and/or line items, contingency and
 * GST, payment terms, delivery, warranty. Both: draft → submitted → approved
 * (someone other than the preparer) or rejected (with a reason) → revise makes
 * the next version. An approved commercial proposal raises the quotation in
 * Sales, once, with the same total.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { FileSignature, Plus, Download, RefreshCw } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import useOpenRecord from '@/hooks/useOpenRecord';
import {
  CrmShell, Action, Filters, Spacer, Badge, MkTable, FormDialog, Field, useCrmAccess,
  fmtL, fmtD, d10, downloadCsv, errText, label,
} from '../crmShared';

const STATUSES = ['draft', 'submitted', 'approved', 'rejected', 'revised'];
const TONE = { draft: 'muted', submitted: 'warn', approved: 'ok', rejected: 'bad', revised: 'muted' };
const arr = d => (Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : Array.isArray(d?.accounts) ? d.accounts : []);
const n = v => (v === '' || v == null ? 0 : Number(v) || 0);
const blankLine = () => ({ description: '', quantity: 1, unit: 'nos', rate: '', discount_pct: 0, tax_pct: 18, hsn_code: '' });

function blankTp(pre = {}) {
  return { title: '', opportunity_id: '', account_id: '', scope_of_work: '', deliverables: '', exclusions: '', assumptions: '', validity_days: 30, notes: '', ...pre };
}
function blankCp(pre = {}) {
  return {
    title: '', opportunity_id: '', account_id: '', technical_proposal_id: '',
    equipment_cost: '', installation_cost: '', civil_cost: '', commissioning_cost: '', amc_cost: '',
    contingency_pct: 0, tax_percentage: 18, payment_terms: '', delivery_weeks: '', warranty_months: 12, incoterms: '', validity_date: '', notes: '',
    items: [], ...pre,
  };
}
/** Same rule as the server (proposals.routes.js recalcCp). */
function cpTotals(f) {
  const heads = n(f.equipment_cost) + n(f.installation_cost) + n(f.civil_cost) + n(f.commissioning_cost) + n(f.amc_cost);
  const lines = (f.items || []).filter(i => String(i.description || '').trim());
  const net = lines.reduce((s, i) => s + n(i.quantity || 1) * n(i.rate) * (1 - n(i.discount_pct) / 100), 0);
  const ltax = lines.reduce((s, i) => s + n(i.quantity || 1) * n(i.rate) * (1 - n(i.discount_pct) / 100) * n(i.tax_pct === '' ? 18 : i.tax_pct) / 100, 0);
  const k = 1 + n(f.contingency_pct) / 100;
  const subtotal = (heads + net) * k;
  const tax = heads * k * n(f.tax_percentage) / 100 + ltax * k;
  return { subtotal, tax, total: subtotal + tax };
}

export default function Proposals({ embedded, setPage }) {
  const toast = useToast();
  const { readOnly, canAdd, canEdit, canDelete } = useCrmAccess();
  const [sp] = useSearchParams();
  const [kind, setKind] = useState(sp.get('kind') === 'technical' ? 'technical' : 'commercial');
  const [f, setF] = useState({ status: '', opportunity_id: sp.get('opportunity_id') || '', account_id: '', search: '', from: '', to: '', hide_revised: '1' });
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [summary, setSummary] = useState([]);
  const [opts, setOpts] = useState({ opps: [], accounts: [], tps: [] });
  const [dialog, setDialog] = useState(null);     // { kind, form, row? }
  const [busy, setBusy] = useState(false);
  const [rejectReason, setRejectReason] = useState(null);

  const path = k => (k === 'technical' ? 'technical-proposals' : 'commercial-proposals');
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const params = Object.fromEntries(Object.entries(f).filter(([, v]) => v));
      const [r, s] = await Promise.all([api.get(`/crm/${path(kind)}`, { params }), api.get('/crm/proposals/summary')]);
      setRows(arr(r.data)); setSummary(s.data?.rows || []);
    } catch (e) { setError(errText(e, 'Could not load proposals')); }
    finally { setLoading(false); }
  }, [kind, f]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    Promise.allSettled([api.get('/crm/opportunities'), api.get('/crm/accounts'), api.get('/crm/technical-proposals', { params: { hide_revised: '1' } })])
      .then(([o, a, t]) => setOpts({
        opps: o.status === 'fulfilled' ? arr(o.value.data) : [], accounts: a.status === 'fulfilled' ? arr(a.value.data) : [],
        tps: t.status === 'fulfilled' ? arr(t.value.data) : [],
      }));
  }, [rows.length]);

  // Deep link: ?new=commercial&opportunity_id=5 (from an opportunity)
  useEffect(() => {
    const nw = sp.get('new');
    if (nw && canAdd) {
      const k = nw === 'technical' ? 'technical' : 'commercial';
      setKind(k);
      setDialog({ kind: k, form: (k === 'technical' ? blankTp : blankCp)({ opportunity_id: sp.get('opportunity_id') || '' }) });
    }
  }, [sp, canAdd]);

  const openRow = useCallback(async (r) => {
    const k = r.proposal_number?.startsWith('TP') || r.scope_of_work !== undefined ? 'technical' : 'commercial';
    try {
      const { data } = await api.get(`/crm/${path(k)}/${r.id}`);
      const form = k === 'technical'
        ? blankTp({ ...data, deliverables: Array.isArray(data.deliverables) ? data.deliverables.join('\n') : '', opportunity_id: data.opportunity_id || '', account_id: data.account_id || '' })
        : blankCp({ ...data, validity_date: d10(data.validity_date), opportunity_id: data.opportunity_id || '', account_id: data.account_id || '',
            technical_proposal_id: data.technical_proposal_id || '', items: (data.items || []).map(i => ({ ...i })) });
      setDialog({ kind: k, row: data, form });
    } catch (e) { toast.error(errText(e, 'Could not open the proposal')); }
  }, [toast]);
  useOpenRecord(rows, openRow);

  const fm = dialog?.form;
  const setFm = (k, v) => setDialog(d => {
    const next = { ...d.form, [k]: v };
    if (k === 'opportunity_id') {        // the customer follows the deal
      const o = opts.opps.find(x => String(x.id) === String(v));
      if (o?.account_id) next.account_id = o.account_id;
      if (!next.title && o) next.title = `${o.opportunity_name} — ${d.kind === 'technical' ? 'technical' : 'commercial'} proposal`;
    }
    return { ...d, form: next };
  });
  const setLine = (i, k, v) => setFm('items', fm.items.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const editable = dialog && (!dialog.row ? canAdd : (canEdit && dialog.row.status === 'draft'));
  const totals = useMemo(() => (dialog?.kind === 'commercial' ? cpTotals(fm) : null), [dialog?.kind, fm]);

  const save = async () => {
    if (!String(fm.title || '').trim()) { toast.error('Title is required'); return; }
    if (!fm.opportunity_id && !fm.account_id) { toast.error('Choose the opportunity or the customer'); return; }
    setBusy(true);
    try {
      const body = dialog.kind === 'technical'
        ? { ...fm, deliverables: String(fm.deliverables || '').split('\n').map(s => s.trim()).filter(Boolean) }
        : { ...fm, items: fm.items };
      const r = dialog.row ? await api.put(`/crm/${path(dialog.kind)}/${dialog.row.id}`, body) : await api.post(`/crm/${path(dialog.kind)}`, body);
      toast.success(dialog.row ? 'Proposal saved' : `Proposal ${r.data?.proposal_number || ''} created`);
      setDialog(null); load();
    } catch (e) { toast.error(errText(e, 'Could not save the proposal')); }
    finally { setBusy(false); }
  };
  const act = async (verb, body) => {
    setBusy(true);
    try {
      const r = await api.post(`/crm/${path(dialog.kind)}/${dialog.row.id}/${verb}`, body);
      if (verb === 'create-quotation') {
        const q = r.data?.quotation;
        toast.success(`Quotation ${q?.quotation_number} raised in Sales`);
        setDialog(null); load();
        if (setPage && q?.id) setPage('Quotations', { open: q.id });
        return;
      }
      toast.success({ submit: 'Submitted for approval', approve: 'Approved', reject: 'Rejected', revise: 'New version created as a draft' }[verb] || 'Done');
      setRejectReason(null); setDialog(null); load();
    } catch (e) { toast.error(errText(e, 'Could not complete that')); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    setBusy(true);
    try { await api.delete(`/crm/${path(dialog.kind)}/${dialog.row.id}`); toast.success('Draft deleted'); setDialog(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not delete')); }
    finally { setBusy(false); }
  };

  const sum = (k, st) => summary.filter(s => s.kind === k && (!st || s.status === st)).reduce((a, s) => a + s.n, 0);
  const cols = [
    { label: 'No.', nowrap: true, strong: true, get: r => r.proposal_number },
    { label: 'Title', clip: true, get: r => r.title || '—' },
    { label: 'Deal', clip: true, get: r => r.opportunity_title || '—' },
    { label: 'Customer', clip: true, get: r => r.customer_name || '—' },
    { label: 'Ver.', num: true, get: r => r.revision || 1 },
    ...(kind === 'commercial' ? [{ label: 'Total', num: true, get: r => fmtL(r.total_amount) }, { label: 'Quotation', get: r => r.quotation_number || '—' }] : []),
    { label: 'Prepared by', get: r => r.prepared_by_name || '—' },
    { label: 'Status', get: r => <Badge value={r.status} tone={TONE[r.status]} /> },
    { label: 'Updated', nowrap: true, get: r => fmtD(r.updated_at || r.created_at) },
  ];
  const exportCsv = () => downloadCsv(`${kind}_proposals.csv`, [
    { key: 'proposal_number', label: 'No.' }, { key: 'title', label: 'Title' }, { key: 'opportunity_title', label: 'Deal' },
    { key: 'customer_name', label: 'Customer' }, { key: 'revision', label: 'Version' }, { key: 'status', label: 'Status' },
    ...(kind === 'commercial' ? [{ key: 'total_amount', label: 'Total' }, { key: 'quotation_number', label: 'Quotation' }] : []),
    { key: 'prepared_by_name', label: 'Prepared by' }, { label: 'Updated', get: r => d10(r.updated_at) },
  ], rows);

  const st = dialog?.row?.status;
  const tpsForDeal = opts.tps.filter(t => !fm?.opportunity_id || String(t.opportunity_id) === String(fm.opportunity_id));

  return (
    <CrmShell embedded={embedded} icon={FileSignature} title="Proposals" readOnly={readOnly}
      subtitle="Technical and commercial proposals on each deal — approved commercial proposals become quotations"
      actions={<>
        <Action icon={RefreshCw} onClick={load}>Refresh</Action>
        <Action icon={Download} onClick={exportCsv} disabled={!rows.length}>CSV</Action>
        {canAdd && <Action icon={Plus} onClick={() => setDialog({ kind: 'technical', form: blankTp({ opportunity_id: f.opportunity_id }) })}>Technical proposal</Action>}
        {canAdd && <Action icon={Plus} primary onClick={() => setDialog({ kind: 'commercial', form: blankCp({ opportunity_id: f.opportunity_id }) })}>Commercial proposal</Action>}
      </>}>

      <div className="mk-chips" style={{ marginBottom: 12 }}>
        {[['commercial', 'Commercial'], ['technical', 'Technical']].map(([k, t]) => (
          <button key={k} type="button" className={`mk-btn mk-btn--sm ${kind === k ? 'mk-btn--primary' : 'mk-btn--ghost'}`} onClick={() => setKind(k)}>
            {t} ({sum(k)}){sum(k, 'submitted') ? ` · ${sum(k, 'submitted')} waiting approval` : ''}
          </button>
        ))}
      </div>

      <Filters>
        <label>Search<input className="mk-search" value={f.search} onChange={e => set('search', e.target.value)} placeholder="Number, title, deal, customer…" /></label>
        <label>Status<select value={f.status} onChange={e => set('status', e.target.value)}><option value="">All</option>{STATUSES.map(s => <option key={s} value={s}>{label(s)}</option>)}</select></label>
        <label>Deal<select value={f.opportunity_id} onChange={e => set('opportunity_id', e.target.value)}><option value="">All</option>{opts.opps.map(o => <option key={o.id} value={o.id}>{o.opportunity_name}</option>)}</select></label>
        <label>Customer<select value={f.account_id} onChange={e => set('account_id', e.target.value)}><option value="">All</option>{opts.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        <label>From<input type="date" value={f.from} onChange={e => set('from', e.target.value)} /></label>
        <label>To<input type="date" value={f.to} onChange={e => set('to', e.target.value)} /></label>
        <label>Versions<select value={f.hide_revised} onChange={e => set('hide_revised', e.target.value)}><option value="1">Latest only</option><option value="">Include old versions</option></select></label>
        <Spacer />
      </Filters>

      <MkTable cols={cols} rows={rows} loading={loading} error={error} onOpen={openRow} dim={r => r.status === 'revised'}
        empty={`No ${kind} proposals match these filters.`} />

      {dialog && (
        <FormDialog width={860}
          title={dialog.row ? `${dialog.row.proposal_number} · ${dialog.row.title || ''}` : `New ${dialog.kind} proposal`}
          badge={dialog.row && <Badge value={st} tone={TONE[st]} />}
          subtitle={dialog.row
            ? [`Version ${dialog.row.revision || 1}`, dialog.row.prepared_by_name && `prepared by ${dialog.row.prepared_by_name}`,
               dialog.row.approved_by_name && `approved by ${dialog.row.approved_by_name}`, dialog.row.reject_reason && `Rejected: ${dialog.row.reject_reason}`,
               st !== 'draft' && 'locked — use Revise to change it'].filter(Boolean).join(' · ')
            : 'Saved as a draft; submit it for approval when ready'}
          onClose={() => { setDialog(null); setRejectReason(null); }} onSave={save} saving={busy} readOnly={!editable}
          extra={dialog.row && <>
            {canDelete && st === 'draft' && <button type="button" className="mk-btn mk-btn--danger" disabled={busy} onClick={remove}>Delete</button>}
            {canEdit && st === 'draft' && <button type="button" className="pulse-btn-secondary" disabled={busy} onClick={() => act('submit')}>Submit for approval</button>}
            {canEdit && st === 'submitted' && rejectReason === null && <>
              <button type="button" className="pulse-btn-secondary" disabled={busy} onClick={() => setRejectReason('')}>Reject</button>
              <button type="button" className="pulse-btn-primary" disabled={busy} onClick={() => act('approve')}>Approve</button>
            </>}
            {canEdit && ['submitted', 'approved', 'rejected'].includes(st) && !dialog.row.quotation_id && <button type="button" className="pulse-btn-secondary" disabled={busy} onClick={() => act('revise')}>Revise</button>}
            {dialog.kind === 'commercial' && st === 'approved' && !dialog.row.quotation_id && canAdd &&
              <button type="button" className="pulse-btn-primary" disabled={busy} onClick={() => act('create-quotation')}>Create quotation</button>}
            {dialog.row.quotation_id && setPage && <button type="button" className="pulse-btn-secondary" onClick={() => setPage('Quotations', { open: dialog.row.quotation_id })}>Open {dialog.row.quotation_number}</button>}
          </>}>
          {rejectReason !== null && (
            <div className="mk-field--full" style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
              <Field label="Why is it rejected?" full><input autoFocus value={rejectReason} onChange={e => setRejectReason(e.target.value)} placeholder="What should the preparer change?" /></Field>
              <button type="button" className="mk-btn mk-btn--danger" disabled={busy || !rejectReason.trim()} onClick={() => act('reject', { reason: rejectReason })}>Reject</button>
              <button type="button" className="mk-btn mk-btn--ghost" onClick={() => setRejectReason(null)}>Cancel</button>
            </div>
          )}
          <Field label="Title" required full><input value={fm.title} onChange={e => setFm('title', e.target.value)} /></Field>
          <Field label="Deal (opportunity)">
            <select value={fm.opportunity_id} onChange={e => setFm('opportunity_id', e.target.value)}>
              <option value="">None</option>{opts.opps.map(o => <option key={o.id} value={o.id}>{o.opportunity_name}</option>)}
            </select>
          </Field>
          <Field label="Customer" hint="Follows the deal">
            <select value={fm.account_id} onChange={e => setFm('account_id', e.target.value)}>
              <option value="">—</option>{opts.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </Field>

          {dialog.kind === 'technical' ? <>
            <Field label="Scope of work" full><textarea rows={5} value={fm.scope_of_work || ''} onChange={e => setFm('scope_of_work', e.target.value)} placeholder="What we will design, supply, install…" /></Field>
            <Field label="Deliverables" full hint="One per line"><textarea rows={4} value={fm.deliverables} onChange={e => setFm('deliverables', e.target.value)} /></Field>
            <Field label="Exclusions" full><textarea rows={3} value={fm.exclusions || ''} onChange={e => setFm('exclusions', e.target.value)} /></Field>
            <Field label="Assumptions" full><textarea rows={3} value={fm.assumptions || ''} onChange={e => setFm('assumptions', e.target.value)} /></Field>
            <Field label="Valid for (days)"><input type="number" min="1" max="365" value={fm.validity_days} onChange={e => setFm('validity_days', e.target.value)} /></Field>
          </> : <>
            <Field label="Technical proposal">
              <select value={fm.technical_proposal_id} onChange={e => setFm('technical_proposal_id', e.target.value)}>
                <option value="">None</option>{tpsForDeal.map(t => <option key={t.id} value={t.id}>{t.proposal_number} · {t.title}</option>)}
              </select>
            </Field>
            <Field label="Valid until"><input type="date" value={fm.validity_date} onChange={e => setFm('validity_date', e.target.value)} /></Field>
            <div className="mk-form-note">Cost heads (₹, before GST)</div>
            {[['equipment_cost', 'Equipment'], ['installation_cost', 'Installation'], ['civil_cost', 'Civil works'], ['commissioning_cost', 'Commissioning'], ['amc_cost', 'AMC']].map(([k, t]) => (
              <Field key={k} label={t}><input type="number" min="0" value={fm[k] ?? ''} onChange={e => setFm(k, e.target.value)} /></Field>
            ))}
            <Field label="Contingency %"><input type="number" min="0" max="100" value={fm.contingency_pct} onChange={e => setFm('contingency_pct', e.target.value)} /></Field>
            <Field label="GST % on cost heads"><input type="number" min="0" max="100" value={fm.tax_percentage} onChange={e => setFm('tax_percentage', e.target.value)} /></Field>

            <div className="mk-field--full">
              <div className="mk-form-note" style={{ marginBottom: 6 }}>Line items (optional)</div>
              <div className="mk-table-wrap"><table className="mk-table">
                <thead><tr><th>Description</th><th className="num">Qty</th><th>Unit</th><th className="num">Rate ₹</th><th className="num">Disc %</th><th className="num">GST %</th><th className="num">Amount</th>{editable && <th />}</tr></thead>
                <tbody>
                  {fm.items.map((l, i) => (
                    <tr key={i}>
                      <td><input value={l.description} onChange={e => setLine(i, 'description', e.target.value)} style={{ width: '100%' }} /></td>
                      <td className="num"><input type="number" min="0" value={l.quantity} onChange={e => setLine(i, 'quantity', e.target.value)} style={{ width: 64 }} /></td>
                      <td><input value={l.unit || ''} onChange={e => setLine(i, 'unit', e.target.value)} style={{ width: 56 }} /></td>
                      <td className="num"><input type="number" min="0" value={l.rate} onChange={e => setLine(i, 'rate', e.target.value)} style={{ width: 96 }} /></td>
                      <td className="num"><input type="number" min="0" max="100" value={l.discount_pct} onChange={e => setLine(i, 'discount_pct', e.target.value)} style={{ width: 56 }} /></td>
                      <td className="num"><input type="number" min="0" max="100" value={l.tax_pct} onChange={e => setLine(i, 'tax_pct', e.target.value)} style={{ width: 56 }} /></td>
                      <td className="num">{fmtL(n(l.quantity || 1) * n(l.rate) * (1 - n(l.discount_pct) / 100))}</td>
                      {editable && <td><button type="button" className="mk-link" onClick={() => setFm('items', fm.items.filter((_, j) => j !== i))}>Remove</button></td>}
                    </tr>
                  ))}
                </tbody>
              </table></div>
              {editable && <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" style={{ marginTop: 6 }} onClick={() => setFm('items', [...fm.items, blankLine()])}><Plus size={13} /> Add line</button>}
            </div>

            <div className="mk-field--full mk-card" style={{ padding: '10px 14px', display: 'flex', gap: 24, flexWrap: 'wrap' }}>
              <span>Subtotal <strong>{fmtL(totals.subtotal)}</strong></span>
              <span>GST <strong>{fmtL(totals.tax)}</strong></span>
              <span>Total <strong>{fmtL(totals.total)}</strong></span>
            </div>
            <Field label="Payment terms" full><input value={fm.payment_terms || ''} onChange={e => setFm('payment_terms', e.target.value)} placeholder="e.g. 30% advance, 60% on delivery, 10% on commissioning" /></Field>
            <Field label="Delivery (weeks)"><input type="number" min="0" value={fm.delivery_weeks ?? ''} onChange={e => setFm('delivery_weeks', e.target.value)} /></Field>
            <Field label="Warranty (months)"><input type="number" min="0" value={fm.warranty_months ?? ''} onChange={e => setFm('warranty_months', e.target.value)} /></Field>
            <Field label="Incoterms"><input value={fm.incoterms || ''} onChange={e => setFm('incoterms', e.target.value)} placeholder="e.g. FOR site" /></Field>
          </>}
          <Field label="Notes" full><textarea rows={3} value={fm.notes || ''} onChange={e => setFm('notes', e.target.value)} /></Field>
        </FormDialog>
      )}
    </CrmShell>
  );
}
