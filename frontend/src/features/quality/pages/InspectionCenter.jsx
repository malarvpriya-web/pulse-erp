// frontend/src/features/quality/pages/InspectionCenter.jsx
//
// Inspection Center (rebuilt 12 Dec 26) — ONE inspection record for the four
// stages: Supplier (at the supplier's works), Incoming (against a GRN),
// In-process and Final (against a production order). Every inspection carries
// the lot quantity, the sample drawn (from a sampling plan), and the quantity
// rejected — so the page can show how much of each lot was inspected and how
// much failed, by stage and by supplier. Supplier and Incoming figures feed the
// supplier scorecard (Procurement → Vendor Center and Quality → Supplier Quality).
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { ScanSearch, Plus, Download, RefreshCw, Layers, Percent, AlertTriangle, Gauge, XCircle, Clock } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen, SectionTitle } from '@/components/pulse-ui';
import ListFilters, { useListFilters } from '@/features/procurement/components/ListFilters';
import {
  STAGES, STAGE_LABEL, STAGE_SHORT, STAGE_HELP, S, Chip, Field, Tabs, EmptyRow, PickList, RESULT_TONE, STATUS_TONE,
  fmtD, fmtN, fmtPct, fmtPpm, today, dateOnly, errText, exportRows, useQualityLookups,
  vendorLabel, vendorSub, itemLabel, itemSub, grnLabel, grnSub, poLabel, poSub, woLabel, woSub, empLabel,
} from '../components/qualityKit';

const MaterialQualityTests = lazy(() => import('./MaterialQualityTests'));

const TABS = [
  { id: 'SUPPLIER', key: 'supplier' }, { id: 'IQC', key: 'incoming' }, { id: 'IPQC', key: 'inprocess' }, { id: 'FQC', key: 'final' },
  { id: 'TESTS', key: 'tests' },
];
const TAB_ALIASES = { iqc: 'IQC', ipqc: 'IPQC', fqc: 'FQC', supplier: 'SUPPLIER', incoming: 'IQC', inprocess: 'IPQC', 'in-process': 'IPQC', final: 'FQC', tests: 'TESTS', material: 'TESTS' };
const initialTab = (defaultTab, pageParams) => {
  const p = new URLSearchParams(window.location.search);
  return TAB_ALIASES[String(p.get('tab') || p.get('stage') || pageParams?.stage || pageParams?.tab || defaultTab || '').toLowerCase()] || 'IQC';
};

const sourceOf = r => (r.stage === 'IPQC' || r.stage === 'FQC')
  ? [r.production_order_no, r.production_product].filter(Boolean).join(' · ') || '—'
  : [r.vendor_name, r.grn_number || r.po_number].filter(Boolean).join(' · ') || '—';
const rejPct = r => (Number(r.sample_qty || r.lot_qty) > 0 && r.rejected_qty != null
  ? (Number(r.rejected_qty) * 100) / Number(r.sample_qty || r.lot_qty) : null);

export default function InspectionCenter({ embedded = false, setPage, pageParams, defaultTab }) {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [tab, setTab] = useState(() => initialTab(defaultTab, pageParams));
  const [rows, setRows] = useState([]);
  const [metrics, setMetrics] = useState({ stages: [], suppliers: [], defects: [] });
  const [loading, setLoading] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [editor, setEditor] = useState(null);       // null | {} (new) | row (edit)
  const [lookups, reloadLookups] = useQualityLookups();
  const stage = tab === 'TESTS' ? null : tab;

  const changeTab = (id) => {
    setTab(id);
    const key = TABS.find(t => t.id === id)?.key;
    const u = new URL(window.location.href); u.searchParams.set('tab', key); u.searchParams.delete('stage');
    window.history.replaceState(window.history.state, '', u);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [m, r] = await Promise.all([
        api.get('/quality/inspect/metrics'),
        stage ? api.get('/quality/inspect', { params: { stage } }) : Promise.resolve({ data: { data: [] } }),
      ]);
      setMetrics(m.data?.data || m.data || { stages: [], suppliers: [] });
      setRows(r.data?.data || []);
    } catch (e) { toast.error(errText(e, 'Could not load inspections')); }
    finally { setLoading(false); }
  }, [stage, toast]);
  useEffect(() => { load(); }, [load]);

  const f = useListFilters(rows, {
    search: r => [r.inspection_no, r.vendor_name, r.item_name, r.item_code, r.grn_number, r.po_number, r.production_order_no, r.batch_number, r.inspector_display, r.inspector_name, r.defect_type],
    selects: [
      { key: 'status', label: 'Status', plural: 'statuses', get: r => r.status },
      { key: 'result', label: 'Result', plural: 'results', get: r => r.overall_result || 'undecided' },
      ...(stage === 'SUPPLIER' || stage === 'IQC' ? [{ key: 'vendor', label: 'Supplier', plural: 'suppliers', get: r => r.vendor_name }] : [{ key: 'order', label: 'Order', plural: 'orders', get: r => r.production_order_no }]),
      { key: 'defect', label: 'Defect', plural: 'defects', get: r => r.defect_type },
    ],
    date: r => r.inspected_at,
  });

  const m = metrics.stages?.find(s => s.stage === stage) || {};
  const counts = Object.fromEntries((metrics.stages || []).map(s => [s.stage, s.lots + (s.open || 0)]));
  const supplierRows = (metrics.suppliers || [])
    .map(s => ({ ...s, fig: s[stage] || {} }))
    .filter(s => s.fig.lots > 0)
    .sort((a, b) => (b.fig.rejection_pct ?? -1) - (a.fig.rejection_pct ?? -1));

  const exportCsv = () => exportRows(`${STAGE_SHORT[stage].toLowerCase()}_inspections.csv`, [
    ['Inspection', 'inspection_no'], ['Date', r => dateOnly(r.inspected_at)], ['Stage', r => STAGE_LABEL[r.stage]],
    ['Supplier', 'vendor_name'], ['GRN', 'grn_number'], ['PO', 'po_number'], ['Production order', 'production_order_no'],
    ['Item', r => [r.item_code, r.item_name].filter(Boolean).join(' — ')], ['Batch', 'batch_number'],
    ['Lot qty', 'lot_qty'], ['Sample qty', 'sample_qty'], ['Accepted qty', 'accepted_qty'], ['Rejected qty', 'rejected_qty'],
    ['Rejection %', r => (rejPct(r) == null ? '' : rejPct(r).toFixed(2))], ['Defect', 'defect_type'], ['Sampling plan', 'sampling_plan_name'],
    ['Accept / reject no.', r => (r.accept_number == null ? '' : `${r.accept_number} / ${r.reject_number}`)], ['Result', 'overall_result'],
    ['Status', 'status'], ['Inspector', r => r.inspector_display || r.inspector_name], ['NCR', 'ncr_number'], ['Remarks', 'remarks'],
  ], f.rows);

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={ScanSearch} eyebrow="Quality" title="Inspection Center"
        subtitle="Supplier, incoming, in-process and final inspections — lot, sample and rejected quantities"
        meta={[
          { value: (metrics.stages || []).reduce((a, s) => a + (s.lots || 0), 0), label: 'lots decided (12 m)' },
          { value: (metrics.stages || []).reduce((a, s) => a + (s.open || 0), 0), label: 'open' },
        ]}
        actions={!readOnly && stage ? (
          <button className="plh-cta" onClick={() => setEditor({ stage })}><Plus size={14} /> New {STAGE_SHORT[stage].toLowerCase()} inspection</button>
        ) : null} />
    )}>
      <Tabs value={tab} onChange={changeTab} tabs={[
        ...STAGES.map(s => ({ id: s, label: STAGE_LABEL[s], count: counts[s] ?? null })),
        { id: 'TESTS', label: 'Parameter tests' },
      ]} />

      {tab === 'TESTS' ? (
        <Suspense fallback={<div style={S.muted}>Loading…</div>}><MaterialQualityTests embedded /></Suspense>
      ) : (
        <>
          <p style={{ ...S.muted, margin: '0 0 12px' }}>{STAGE_HELP[stage]}</p>
          <StatBand cols={6}>
            <Stat index={0} icon={Layers} tone="primary" label="Lots decided" value={fmtN(m.lots)} sub={`${fmtN(m.lot_qty)} pcs in those lots`} />
            <Stat index={1} icon={Percent} tone="info" label="Inspection ratio" value={fmtPct(m.inspection_ratio_pct)} sub={`${fmtN(m.inspected_qty)} pcs inspected`} />
            <Stat index={2} icon={AlertTriangle} tone={m.rejection_pct > 2 ? 'danger' : 'warning'} label="Rejection" value={fmtPct(m.rejection_pct, 2)} sub={`${fmtN(m.rejected_qty)} pcs rejected`} />
            <Stat index={3} icon={Gauge} tone="info" label="PPM" value={fmtPpm(m.ppm)} sub="defective parts per million inspected" />
            <Stat index={4} icon={XCircle} tone={m.lot_failure_pct > 0 ? 'danger' : 'success'} label="Lots rejected" value={fmtPct(m.lot_failure_pct)} sub={`${fmtN(m.lots_rejected)} of ${fmtN(m.lots)} lots`} />
            <Stat index={5} icon={Clock} tone="warning" label="Open" value={fmtN(m.open)} sub="pending or in progress" />
          </StatBand>
          <div style={{ ...S.muted, margin: '-4px 0 12px' }}>Last 12 months, decided inspections. Inspection ratio = sample ÷ lot; rejection and PPM are measured on the pieces inspected.</div>

          <div style={S.bar}>
            <div style={{ flex: 1 }}><ListFilters f={f} placeholder="Search number, supplier, item, GRN, order, batch…" /></div>
            <button className="pulse-btn-secondary" onClick={() => { load(); reloadLookups(true); }} title="Refresh"><RefreshCw size={13} /></button>
            <button className="pulse-btn-secondary" onClick={exportCsv} disabled={!f.rows.length}><Download size={13} /> CSV</button>
          </div>

          <div style={S.card}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>
                {['Inspection', 'Date', stage === 'IPQC' || stage === 'FQC' ? 'Production order' : 'Supplier · GRN / PO', 'Item', 'Lot', 'Sample', 'Rejected', 'Rej. %', 'Result', 'Status'].map((h, i) => (
                  <th key={h} style={{ ...S.th, ...(i >= 4 && i <= 7 ? S.num : null) }}>{h}</th>
                ))}
              </tr></thead>
              <tbody>
                {(loading || !f.rows.length) && <EmptyRow cols={10} loading={loading} any={rows.length > 0} none={`No ${STAGE_SHORT[stage].toLowerCase()} inspections yet.`} />}
                {!loading && f.rows.map(r => (
                  <tr key={r.id} {...rowOpen(() => setOpenId(r.id))}>
                    <td style={{ ...S.td, fontWeight: 600, color: '#6B3FDB', whiteSpace: 'nowrap' }}>{r.inspection_no || `#${r.id}`}</td>
                    <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(r.completed_at || r.inspected_at)}</td>
                    <td style={S.td}>{sourceOf(r)}</td>
                    <td style={S.td}>{r.item_name || r.production_product || '—'}{r.batch_number ? <div style={S.muted}>Batch {r.batch_number}</div> : null}</td>
                    <td style={{ ...S.td, ...S.num }}>{fmtN(r.lot_qty, 3)}</td>
                    <td style={{ ...S.td, ...S.num }}>{fmtN(r.sample_qty, 3)}</td>
                    <td style={{ ...S.td, ...S.num, color: Number(r.rejected_qty) > 0 ? '#b91c1c' : undefined }}>{fmtN(r.rejected_qty, 3)}</td>
                    <td style={{ ...S.td, ...S.num }}>{rejPct(r) == null ? '—' : fmtPct(rejPct(r), 1)}</td>
                    <td style={S.td}><Chip value={r.overall_result} map={RESULT_TONE} /></td>
                    <td style={S.td}><Chip value={r.status} map={STATUS_TONE} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {(stage === 'SUPPLIER' || stage === 'IQC') && (
            <>
              <div style={{ marginTop: 20 }}><SectionTitle>By supplier — {STAGE_LABEL[stage].toLowerCase()}, last 12 months</SectionTitle></div>
              <div style={S.card}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead><tr>{['Supplier', 'Lots', 'Lot qty', 'Inspected', 'Rejected', 'Inspection ratio', 'Rejection %', 'PPM', 'Lots rejected'].map((h, i) => <th key={h} style={{ ...S.th, ...(i ? S.num : null) }}>{h}</th>)}</tr></thead>
                  <tbody>
                    {!supplierRows.length && <EmptyRow cols={9} none="No decided inspections for any supplier at this stage yet." />}
                    {supplierRows.map(s => (
                      <tr key={s.vendor_id} {...rowOpen(() => setPage?.('SupplierQuality', { vendor: s.vendor_id }))}>
                        <td style={{ ...S.td, fontWeight: 600 }}>{s.vendor_name}</td>
                        <td style={{ ...S.td, ...S.num }}>{fmtN(s.fig.lots)}</td>
                        <td style={{ ...S.td, ...S.num }}>{fmtN(s.fig.lot_qty)}</td>
                        <td style={{ ...S.td, ...S.num }}>{fmtN(s.fig.inspected_qty)}</td>
                        <td style={{ ...S.td, ...S.num }}>{fmtN(s.fig.rejected_qty)}</td>
                        <td style={{ ...S.td, ...S.num }}>{fmtPct(s.fig.inspection_ratio_pct)}</td>
                        <td style={{ ...S.td, ...S.num, color: s.fig.rejection_pct > 2 ? '#b91c1c' : undefined, fontWeight: 600 }}>{fmtPct(s.fig.rejection_pct, 2)}</td>
                        <td style={{ ...S.td, ...S.num }}>{fmtPpm(s.fig.ppm)}</td>
                        <td style={{ ...S.td, ...S.num }}>{fmtN(s.fig.lots_rejected)} / {fmtN(s.fig.lots)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div style={{ ...S.muted, marginTop: 6 }}>The full supplier view — supplier + incoming combined, NCRs, CAPAs, audits and the scorecard — is in Quality → Supplier Quality.</div>
            </>
          )}
        </>
      )}

      {openId && (
        <InspectionDialog id={openId} readOnly={readOnly} lookups={lookups} setPage={setPage}
          onClose={() => setOpenId(null)} onChanged={load}
          onEdit={row => { setOpenId(null); setEditor(row); }} />
      )}
      {editor && (
        <InspectionEditor initial={editor} lookups={lookups} onClose={() => setEditor(null)}
          onSaved={(row) => { setEditor(null); load(); if (row?.id) setOpenId(row.id); }} />
      )}
    </PageShell>
  );
}

/* ── create / edit ───────────────────────────────────────────────────────── */
function InspectionEditor({ initial, lookups, onClose, onSaved }) {
  const toast = useToast();
  const isEdit = !!initial.id;
  const [form, setForm] = useState(() => ({
    stage: initial.stage || 'IQC', vendor_id: initial.vendor_id ?? '', po_id: initial.po_id ?? '', grn_id: initial.grn_id ?? '',
    item_id: initial.item_id ?? '', production_order_id: initial.production_order_id ?? '', batch_number: initial.batch_number || '',
    lot_qty: initial.lot_qty != null ? Number(initial.lot_qty) : '', sample_qty: initial.sample_qty != null ? Number(initial.sample_qty) : '',
    sampling_plan_id: initial.sampling_plan_id ?? '', checklist_id: initial.checklist_id ?? '', instrument_id: initial.instrument_id ?? '',
    inspection_location: initial.inspection_location || '', planned_date: dateOnly(initial.planned_date) || (isEdit ? '' : today()),
    inspector_id: initial.inspector_id ?? '', inspector_name: initial.inspector_name || '', remarks: initial.remarks || '',
  }));
  const [preview, setPreview] = useState(null);
  const [plan, setPlan] = useState(null);
  const [saving, setSaving] = useState(false);
  const set = (k, v) => setForm(p => ({ ...p, [k]: v }));
  const st = form.stage;
  const isSupply = st === 'SUPPLIER' || st === 'IQC';

  const grn = lookups.grns.find(g => String(g.id) === String(form.grn_id));
  const grnLines = Array.isArray(grn?.lines) ? grn.lines : [];
  const pos = form.vendor_id ? lookups.purchase_orders.filter(p => String(p.vendor_id) === String(form.vendor_id)) : lookups.purchase_orders;
  const checklists = lookups.checklists.filter(c => c.type === st);
  const items = st === 'IQC' && grnLines.length
    ? lookups.items.filter(i => grnLines.some(l => String(l.item_id) === String(i.id)))
    : lookups.items;

  // Inspection plan for this stage / item / supplier → checklist and sampling plan.
  useEffect(() => {
    if (isEdit) return;
    let live = true;
    api.get('/quality/inspect/suggest', { params: { stage: st, item_id: form.item_id || undefined, vendor_id: form.vendor_id || undefined, lot_qty: form.lot_qty || undefined } })
      .then(r => {
        if (!live) return;
        const s = r.data?.data; setPlan(s);
        if (s) setForm(p => ({
          ...p,
          checklist_id: p.checklist_id || s.checklist_id || '',
          sampling_plan_id: p.sampling_plan_id || s.sampling_plan_id || '',
        }));
      }).catch(() => {});
    return () => { live = false; };
  }, [st, form.item_id, form.vendor_id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sample size, accept and reject numbers for the lot.
  useEffect(() => {
    if (!form.sampling_plan_id || !(Number(form.lot_qty) > 0)) { setPreview(null); return undefined; }
    let live = true;
    api.get(`/quality/sampling-plans/${form.sampling_plan_id}/preview`, { params: { lot_qty: form.lot_qty } })
      .then(r => { if (live) setPreview(r.data?.data || null); }).catch(() => live && setPreview(null));
    return () => { live = false; };
  }, [form.sampling_plan_id, form.lot_qty]);

  const pickGrn = (id, g) => {
    const lines = Array.isArray(g?.lines) ? g.lines : [];
    setForm(p => ({
      ...p, grn_id: id ?? '', vendor_id: g?.vendor_id ?? p.vendor_id, po_id: g?.po_id ?? p.po_id,
      item_id: lines.length === 1 ? lines[0].item_id : (lines.some(l => String(l.item_id) === String(p.item_id)) ? p.item_id : ''),
      lot_qty: lines.length === 1 && lines[0].qty != null ? Number(lines[0].qty) : p.lot_qty,
    }));
  };
  const pickItem = (id) => {
    const line = grnLines.find(l => String(l.item_id) === String(id));
    setForm(p => ({ ...p, item_id: id ?? '', lot_qty: line?.qty != null ? Number(line.qty) : p.lot_qty }));
  };
  const pickOrder = (id, wo) => setForm(p => ({ ...p, production_order_id: id ?? '', item_id: wo?.item_id ?? p.item_id, lot_qty: wo?.quantity != null ? Number(wo.quantity) : p.lot_qty }));

  const save = async () => {
    if (st === 'SUPPLIER' && !form.vendor_id && !form.po_id) return toast.error('Choose the supplier');
    if (st === 'IQC' && !form.grn_id && !form.vendor_id) return toast.error('Choose the GRN (or at least the supplier)');
    if ((st === 'IPQC' || st === 'FQC') && !form.production_order_id && !form.item_id) return toast.error('Choose the production order (or the item)');
    if (form.lot_qty !== '' && Number(form.lot_qty) <= 0) return toast.error('Lot quantity must be more than 0');
    if (form.sample_qty !== '' && form.lot_qty !== '' && Number(form.sample_qty) > Number(form.lot_qty)) return toast.error('Sample cannot be larger than the lot');
    setSaving(true);
    try {
      const body = Object.fromEntries(Object.entries(form).map(([k, v]) => [k, v === '' ? null : v]));
      if (body.sample_qty == null && preview?.sample) body.sample_qty = preview.sample;
      const r = isEdit ? await api.put(`/quality/inspect/${initial.id}`, body) : await api.post('/quality/inspect', body);
      toast.success(isEdit ? 'Inspection updated' : 'Inspection created');
      onSaved(r.data?.data);
    } catch (e) { toast.error(errText(e, 'Could not save')); }
    finally { setSaving(false); }
  };

  return (
    <RecordDialog width={760} title={isEdit ? `Edit ${initial.inspection_no || 'inspection'}` : `New ${STAGE_LABEL[st].toLowerCase()}`}
      subtitle={STAGE_HELP[st]} onClose={onClose} fields={[]}
      actions={<><button className="pulse-btn-secondary" onClick={onClose}>Cancel</button><button className="pulse-btn-primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</button></>}>
      <div style={S.grid3}>
        {!isEdit && (
          <Field label="Stage *">
            <select style={S.inp} value={st} onChange={e => setForm(p => ({ ...p, stage: e.target.value, checklist_id: '' }))}>
              {STAGES.map(s => <option key={s} value={s}>{STAGE_LABEL[s]}</option>)}
            </select>
          </Field>
        )}
        {st === 'IQC' && (
          <Field label="GRN *" span={isEdit ? 2 : 1}>
            <PickList options={lookups.grns} value={form.grn_id} onChange={pickGrn} getLabel={grnLabel} getSub={grnSub} placeholder="Pick the receipt…" />
          </Field>
        )}
        {isSupply && (
          <Field label={st === 'SUPPLIER' ? 'Supplier *' : 'Supplier'}>
            <PickList options={lookups.vendors} value={form.vendor_id} onChange={id => setForm(p => ({ ...p, vendor_id: id ?? '', po_id: '' }))} getLabel={vendorLabel} getSub={vendorSub} placeholder="Pick supplier…" />
          </Field>
        )}
        {isSupply && (
          <Field label="Purchase order">
            <PickList options={pos} value={form.po_id} onChange={(id, p) => setForm(x => ({ ...x, po_id: id ?? '', vendor_id: p?.vendor_id ?? x.vendor_id }))} getLabel={poLabel} getSub={poSub} placeholder="Pick PO…" />
          </Field>
        )}
        {!isSupply && (
          <Field label="Production order *" span={isEdit ? 2 : 1}>
            <PickList options={lookups.production_orders} value={form.production_order_id} onChange={pickOrder} getLabel={woLabel} getSub={woSub} placeholder="Pick the order…" />
          </Field>
        )}
        <Field label="Item">
          <PickList options={items} value={form.item_id} onChange={pickItem} getLabel={itemLabel} getSub={itemSub} placeholder="Pick item…" />
        </Field>
        <Field label="Batch / lot no."><input style={S.inp} value={form.batch_number} onChange={e => set('batch_number', e.target.value)} /></Field>
        <Field label="Lot quantity" hint="Pieces in the lot offered for inspection">
          <input type="number" min="0" step="any" style={S.inp} value={form.lot_qty} onChange={e => set('lot_qty', e.target.value)} />
        </Field>
        <Field label="Sampling plan">
          <PickList options={lookups.sampling_plans} value={form.sampling_plan_id} onChange={id => set('sampling_plan_id', id ?? '')} getLabel={p => p.name} getSub={p => (p.company_id ? 'Company plan' : 'Standard plan')} placeholder="Pick plan…" />
        </Field>
        <Field label="Sample quantity" hint={preview ? `Plan says: inspect ${fmtN(preview.sample)} · accept ≤ ${preview.accept} defective · reject at ${preview.reject}` : 'Leave blank to use the plan’s sample size'}>
          <input type="number" min="0" step="any" style={S.inp} value={form.sample_qty} placeholder={preview?.sample != null ? String(preview.sample) : ''} onChange={e => set('sample_qty', e.target.value)} />
        </Field>
        <Field label="Checklist">
          <PickList options={checklists} value={form.checklist_id} onChange={id => set('checklist_id', id ?? '')} getLabel={c => c.name} getSub={c => `${(c.items || []).length} checks`} placeholder={checklists.length ? 'Pick checklist…' : 'No checklist for this stage yet'} />
        </Field>
        <Field label="Instrument">
          <PickList options={lookups.instruments} value={form.instrument_id} onChange={id => set('instrument_id', id ?? '')} getLabel={i => `${i.equipment_id} — ${i.name}`} getSub={i => `${i.calibration_status} · due ${fmtD(i.next_calibration_date)}`} placeholder="Pick instrument…" />
        </Field>
        <Field label="Inspector">
          <PickList options={lookups.employees} value={form.inspector_id} onChange={(id, e) => setForm(p => ({ ...p, inspector_id: id ?? '', inspector_name: e?.name || p.inspector_name }))} getLabel={empLabel} getSub={e => e.department} placeholder="Pick inspector…" />
        </Field>
        <Field label={st === 'SUPPLIER' ? 'Location (supplier works)' : 'Location'}><input style={S.inp} value={form.inspection_location} onChange={e => set('inspection_location', e.target.value)} /></Field>
        <Field label="Planned date"><input type="date" style={S.inp} value={form.planned_date} onChange={e => set('planned_date', e.target.value)} /></Field>
      </div>
      <Field label="Remarks"><textarea rows={2} style={S.inp} value={form.remarks} onChange={e => set('remarks', e.target.value)} /></Field>
      {plan?.inspection_plan_id && (
        <p style={{ ...S.muted, marginTop: 10 }}>
          Inspection plan applies: {plan.mandatory ? 'this inspection is mandatory' : 'recommended'}{plan.sampling_plan_name ? ` · ${plan.sampling_plan_name}` : ''} (Quality → Quality Planning).
        </p>
      )}
    </RecordDialog>
  );
}

/* ── open one: checklist, quantities, decision ───────────────────────────── */
function InspectionDialog({ id, readOnly, lookups, setPage, onClose, onChanged, onEdit }) {
  const toast = useToast();
  const [d, setD] = useState(null);
  const [items, setItems] = useState({});
  const [qty, setQty] = useState({ rejected_qty: '', accepted_qty: '', defect_type: '' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api.get(`/quality/inspect/${id}`);
      const x = r.data?.data; setD(x);
      setItems(Object.fromEntries((x?.items || []).map(i => [i.id, { result: i.result || '', actual_value: i.actual_value ?? '', notes: i.notes || '' }])));
      setQty({ rejected_qty: x?.rejected_qty != null ? Number(x.rejected_qty) : '', accepted_qty: x?.accepted_qty != null ? Number(x.accepted_qty) : '', defect_type: x?.defect_type || '' });
    } catch (e) { toast.error(errText(e, 'Could not open the inspection')); onClose(); }
  }, [id, toast, onClose]);
  useEffect(() => { load(); }, [load]);

  const setItem = (iid, k, v) => setItems(p => {
    const cur = { ...p[iid], [k]: v };
    const spec = d?.items?.find(i => i.id === iid);
    // A numeric check with limits decides itself from the reading.
    if (k === 'actual_value' && spec?.measurement_type === 'numeric' && v !== '' && (spec.min != null || spec.max != null)) {
      const n = Number(v);
      cur.result = (spec.min != null && n < spec.min) || (spec.max != null && n > spec.max) ? 'fail' : 'pass';
    }
    return { ...p, [iid]: cur };
  });

  const put = async (body, msg) => {
    setBusy(true);
    try {
      const r = await api.put(`/quality/inspect/${id}`, body);
      toast.success(msg);
      if (r.data?.auto_ncr) toast.info?.(`NCR ${r.data.auto_ncr.ncr_number} raised for the rejection`);
      await load(); onChanged();
    } catch (e) { toast.error(errText(e, 'Could not save')); }
    finally { setBusy(false); }
  };
  const payload = () => ({
    item_results: Object.entries(items).map(([item_id, v]) => ({ item_id, ...v })),
    rejected_qty: qty.rejected_qty === '' ? null : qty.rejected_qty,
    ...(qty.accepted_qty !== '' ? { accepted_qty: qty.accepted_qty } : {}),
    defect_type: qty.defect_type || null,
  });
  const decide = (result) => {
    if (result !== 'pass' && !String(qty.defect_type).trim() && Number(qty.rejected_qty) > 0) return toast.error('Name the defect type for the rejected pieces');
    if (result === 'fail' && !window.confirm('Reject this lot? A rejected lot holds the GRN stock / production order and raises an NCR when Quality Settings say so.')) return;
    put({ ...payload(), overall_result: result }, result === 'pass' ? 'Lot accepted' : result === 'fail' ? 'Lot rejected' : 'Accepted with deviation');
  };
  const remove = async () => {
    if (!window.confirm('Delete this inspection?')) return;
    try { await api.delete(`/quality/inspect/${id}`); toast.success('Deleted'); onChanged(); onClose(); }
    catch (e) { toast.error(errText(e, 'Could not delete')); }
  };

  if (!d) return null;
  const decided = d.status === 'completed';
  const cancelled = d.status === 'cancelled';
  const sample = Number(d.sample_qty || d.lot_qty || 0);
  const rej = Number(qty.rejected_qty || 0);
  const hint = d.reject_number != null && qty.rejected_qty !== ''
    ? (rej >= d.reject_number ? `${rej} defective ≥ reject number ${d.reject_number} → the plan says REJECT the lot.` : `${rej} defective ≤ accept number ${d.accept_number} → the plan says ACCEPT the lot.`)
    : null;
  const canEdit = !readOnly && !cancelled;

  return (
    <RecordDialog width={820} title={d.inspection_no || `Inspection #${d.id}`} subtitle={`${STAGE_LABEL[d.stage]} · ${sourceOf(d)}`}
      badge={d.overall_result ? d.overall_result.toUpperCase() : d.status} onClose={onClose}
      fields={[
        ['Item', [d.item_code, d.item_name].filter(Boolean).join(' — ') || d.production_product || '—'],
        ['Batch', d.batch_number || '—'],
        ['Lot quantity', fmtN(d.lot_qty, 3)],
        ['Sample', `${fmtN(d.sample_qty, 3)}${d.inspection_ratio_pct != null ? ` (${fmtPct(d.inspection_ratio_pct)} of lot)` : ''}`],
        ['Sampling plan', d.sampling_plan_name ? `${d.sampling_plan_name}${d.accept_number != null ? ` · Ac ${d.accept_number} / Re ${d.reject_number}` : ''}` : '—'],
        ['Checklist', d.checklist_name || '—'],
        ['Instrument', d.instrument_name ? `${d.instrument_code} — ${d.instrument_name} (${d.instrument_calibration_status})` : '—'],
        ['Inspector', d.inspector_display || d.inspector_name || '—'],
        ['Planned', fmtD(d.planned_date)], ['Decided', fmtD(d.completed_at)],
        ['NCR', d.ncr_number || '—'], ['Remarks', d.remarks || '—'],
      ]}
      actions={(
        <>
          {d.ncr_number && <button className="pulse-btn-secondary" onClick={() => setPage?.('NCRManagement', { ncr: d.ncr_id })}>Open NCR</button>}
          {canEdit && !decided && <button className="pulse-btn-secondary" onClick={remove}>Delete</button>}
          {canEdit && !decided && <button className="pulse-btn-secondary" disabled={busy} onClick={() => put({ status: 'cancelled' }, 'Inspection cancelled')}>Cancel inspection</button>}
          {canEdit && decided && <button className="pulse-btn-secondary" disabled={busy} onClick={() => window.confirm('Reopen this inspection to change its result?') && put({ reopen: true }, 'Reopened')}>Reopen</button>}
          {canEdit && <button className="pulse-btn-secondary" onClick={() => onEdit(d)}>Edit details</button>}
        </>
      )}>
      {(d.items || []).length > 0 && (
        <>
          <SectionTitle>Checklist</SectionTitle>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {d.items.map(it => (
              <div key={it.id} style={{ border: '1px solid #ececf3', borderRadius: 8, padding: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{it.description}{it.specification ? <span style={{ ...S.muted, fontWeight: 400 }}> · {it.specification}</span> : null}</div>
                  <Chip value={items[it.id]?.result} map={{ pass: 'good', fail: 'bad', na: 'muted' }} />
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  {['pass', 'fail', 'na'].map(v => (
                    <button key={v} type="button" disabled={decided || !canEdit} onClick={() => setItem(it.id, 'result', v)}
                      style={{ padding: '4px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: decided ? 'default' : 'pointer',
                        border: `1.5px solid ${items[it.id]?.result === v ? '#6B3FDB' : '#e5e7eb'}`, background: items[it.id]?.result === v ? '#ede9fe' : '#fff' }}>
                      {v === 'na' ? 'N/A' : v.toUpperCase()}
                    </button>
                  ))}
                  <input disabled={decided || !canEdit} placeholder={it.measurement_type === 'numeric' ? `Reading${it.unit ? ` (${it.unit})` : ''}` : 'Observation'} value={items[it.id]?.actual_value ?? ''}
                    onChange={e => setItem(it.id, 'actual_value', e.target.value)} style={{ ...S.inp, width: 160 }} />
                  <input disabled={decided || !canEdit} placeholder="Notes" value={items[it.id]?.notes ?? ''} onChange={e => setItem(it.id, 'notes', e.target.value)} style={{ ...S.inp, flex: 1, minWidth: 140 }} />
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <SectionTitle>Quantities</SectionTitle>
      <div style={S.grid3}>
        <Field label={`Rejected (defective) of ${fmtN(sample, 3)} inspected`}>
          <input type="number" min="0" step="any" style={S.inp} disabled={decided || !canEdit} value={qty.rejected_qty} onChange={e => setQty(q => ({ ...q, rejected_qty: e.target.value }))} />
        </Field>
        <Field label="Accepted into stock / next step" hint="Blank = lot minus rejected (0 when the lot is rejected)">
          <input type="number" min="0" step="any" style={S.inp} disabled={decided || !canEdit} value={qty.accepted_qty} onChange={e => setQty(q => ({ ...q, accepted_qty: e.target.value }))} />
        </Field>
        <Field label="Defect type">
          <input list="qc-defects" style={S.inp} disabled={decided || !canEdit} value={qty.defect_type} onChange={e => setQty(q => ({ ...q, defect_type: e.target.value }))} placeholder="e.g. Dimensional" />
          <datalist id="qc-defects">{['Dimensional', 'Visual / finish', 'Workmanship', 'Material', 'Functional', 'Packing / damage', 'Documentation', 'Wrong item'].map(v => <option key={v} value={v} />)}</datalist>
        </Field>
      </div>
      {sample > 0 && qty.rejected_qty !== '' && <p style={{ ...S.muted, margin: '8px 0 0' }}>Rejection on this lot: {fmtPct((rej * 100) / sample, 2)} · {fmtPpm(Math.round((rej * 1e6) / sample))} PPM. {hint}</p>}

      {canEdit && !decided && (
        <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <button className="pulse-btn-secondary" disabled={busy} onClick={() => put(payload(), 'Progress saved')}>Save progress</button>
          <button className="pulse-btn-secondary" disabled={busy} onClick={() => decide('conditional')} style={{ borderColor: '#f59e0b', color: '#92400e' }}>Accept with deviation</button>
          <button className="pulse-btn-secondary" disabled={busy} onClick={() => decide('fail')} style={{ borderColor: '#dc2626', color: '#b91c1c' }}>Reject lot</button>
          <button className="pulse-btn-primary" disabled={busy} onClick={() => decide('pass')}>Accept lot</button>
        </div>
      )}
    </RecordDialog>
  );
}
