// frontend/src/features/quality/pages/QualityPlanning.jsx
//
// Quality Planning (new 12 Dec 26) — what gets inspected, how, and how much:
//   Checklists        the checks an inspector runs, per stage
//   Sampling plans    how many pieces of a lot to inspect, and the accept /
//                     reject numbers (AQL tables, % sample, fixed, 100 %)
//   Inspection plans  which item / supplier needs which inspection at which
//                     stage — the Inspection Center pre-fills from these
//   Dispatch QC       which inspections an order or product must pass before
//                     it can be dispatched (read by the dispatch gate)
import { useCallback, useEffect, useState } from 'react';
import { ClipboardCheck, Plus, Trash2 } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import { PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import ListFilters, { useListFilters } from '@/features/procurement/components/ListFilters';
import {
  STAGES, STAGE_LABEL, S, Chip, Field, Tabs, EmptyRow, PickList, errText, fmtD, fmtN, useQualityLookups, invalidateLookups,
  vendorLabel, vendorSub, itemLabel, itemSub,
} from '../components/qualityKit';

const CHECK_TYPES = [...STAGES, 'FAT'];
const TYPE_LABEL = { ...STAGE_LABEL, FAT: 'FAT / SAT' };
const METHOD_LABEL = { aql: 'AQL table', percent: '% of lot', fixed: 'Fixed sample', full: '100 % inspection' };
const TABS = [
  { id: 'checklists', label: 'Checklists' }, { id: 'sampling', label: 'Sampling plans' },
  { id: 'plans', label: 'Inspection plans' }, { id: 'dispatch', label: 'Dispatch QC' },
];

export default function QualityPlanning({ embedded = false }) {
  const [tab, setTab] = useState(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    return TABS.some(x => x.id === t) ? t : 'checklists';
  });
  const change = (id) => {
    setTab(id);
    const u = new URL(window.location.href); u.searchParams.set('tab', id); window.history.replaceState(window.history.state, '', u);
  };
  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={ClipboardCheck} eyebrow="Quality" title="Quality Planning"
        subtitle="Checklists, sampling plans, and which item or supplier needs which inspection" />
    )}>
      <Tabs tabs={TABS} value={tab} onChange={change} />
      {tab === 'checklists' && <Checklists />}
      {tab === 'sampling' && <SamplingPlans />}
      {tab === 'plans' && <InspectionPlans />}
      {tab === 'dispatch' && <DispatchQc />}
    </PageShell>
  );
}

function useList(path) {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get(path); setRows(r.data?.data || []); }
    catch (e) { toast.error(errText(e, 'Could not load')); }
    finally { setLoading(false); }
  }, [path, toast]);
  useEffect(() => { load(); }, [load]);
  return [rows, loading, load];
}

/* ── checklists ──────────────────────────────────────────────────────────── */
function Checklists() {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [rows, loading, load] = useList('/quality/checklists?include_inactive=1');
  const [edit, setEdit] = useState(null);
  const f = useListFilters(rows, {
    search: r => [r.name, r.description],
    selects: [
      { key: 'type', label: 'Stage', plural: 'stages', get: r => r.type, labelOf: v => TYPE_LABEL[v] || v },
      { key: 'active', label: 'State', plural: 'states', get: r => (r.active === false ? 'retired' : 'active') },
    ],
  });
  const save = async (form) => {
    try {
      const body = { name: form.name, type: form.type, description: form.description, items: form.items, active: form.active };
      if (form.id) await api.put(`/quality/checklists/${form.id}`, body); else await api.post('/quality/checklists', body);
      toast.success('Checklist saved'); invalidateLookups(); setEdit(null); load();
    } catch (e) { toast.error(errText(e, 'Could not save')); }
  };
  const retire = async (r) => {
    if (!window.confirm(`Retire "${r.name}"? Inspections already done keep it.`)) return;
    try { await api.delete(`/quality/checklists/${r.id}`); toast.success('Retired'); invalidateLookups(); setEdit(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not retire')); }
  };
  return (
    <>
      <div style={S.bar}>
        <div style={{ flex: 1 }}><ListFilters f={f} placeholder="Search checklist…" /></div>
        {!readOnly && <button className="pulse-btn-primary" onClick={() => setEdit({ name: '', type: 'IQC', description: '', items: [{ criteria: '', measurement_type: 'pass_fail' }], active: true })}><Plus size={13} /> New checklist</button>}
      </div>
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Checklist', 'Stage', 'Checks', 'Used in', 'Owner', 'State'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
          <tbody>
            {(loading || !f.rows.length) && <EmptyRow cols={6} loading={loading} any={rows.length > 0} />}
            {!loading && f.rows.map(r => (
              <tr key={r.id} {...rowOpen(() => setEdit({ ...r, items: (r.items || []).map(i => ({ ...i })) }))}>
                <td style={{ ...S.td, fontWeight: 600 }}>{r.name}{r.description ? <div style={S.muted}>{r.description}</div> : null}</td>
                <td style={S.td}>{TYPE_LABEL[r.type] || r.type}</td>
                <td style={S.td}>{(r.items || []).length}</td>
                <td style={S.td}>{fmtN(r.used_count)} inspections</td>
                <td style={S.td}>{r.company_id ? 'Company' : 'Standard'}</td>
                <td style={S.td}><Chip value={r.active === false ? 'retired' : 'active'} map={{ active: 'good', retired: 'muted' }} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {edit && <ChecklistEditor value={edit} readOnly={readOnly || (!!edit.id && !edit.company_id)} canCopy={!readOnly && !!edit.id && !edit.company_id} onClose={() => setEdit(null)} onSave={save} onRetire={retire} />}
    </>
  );
}

function ChecklistEditor({ value, readOnly, canCopy, onClose, onSave, onRetire }) {
  const [form, setForm] = useState(value);
  const setStep = (i, k, v) => setForm(p => ({ ...p, items: p.items.map((s, j) => (j === i ? { ...s, [k]: v } : s)) }));
  const move = (i, d) => setForm(p => { const a = [...p.items]; const j = i + d; if (j < 0 || j >= a.length) return p; [a[i], a[j]] = [a[j], a[i]]; return { ...p, items: a }; });
  return (
    <RecordDialog width={820} title={form.id ? form.name : 'New checklist'} subtitle={canCopy ? 'Standard checklist — shared by every company. Copy it to make your own version.' : null} onClose={onClose} fields={[]}
      actions={canCopy ? (
        <><button className="pulse-btn-secondary" onClick={onClose}>Close</button><button className="pulse-btn-primary" onClick={() => onSave({ ...form, id: null, name: `${form.name} (company)`, active: true })}>Copy as company checklist</button></>
      ) : readOnly ? null : (
        <>
          {form.id && form.active !== false && <button className="pulse-btn-secondary" onClick={() => onRetire(form)}>Retire</button>}
          {form.id && form.active === false && <button className="pulse-btn-secondary" onClick={() => onSave({ ...form, active: true })}>Bring back</button>}
          <button className="pulse-btn-secondary" onClick={onClose}>Cancel</button>
          <button className="pulse-btn-primary" onClick={() => onSave(form)}>Save</button>
        </>
      )}>
      <div style={S.grid3}>
        <Field label="Name *" span={2}><input style={S.inp} disabled={readOnly} value={form.name} onChange={e => setForm(p => ({ ...p, name: e.target.value }))} /></Field>
        <Field label="Stage *">
          <select style={S.inp} disabled={readOnly} value={form.type} onChange={e => setForm(p => ({ ...p, type: e.target.value }))}>
            {CHECK_TYPES.map(t => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
          </select>
        </Field>
      </div>
      <Field label="Description"><input style={S.inp} disabled={readOnly} value={form.description || ''} onChange={e => setForm(p => ({ ...p, description: e.target.value }))} /></Field>
      <div style={{ marginTop: 14, fontWeight: 600, fontSize: 13 }}>Checks</div>
      <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 6 }}>
        <thead><tr>{['#', 'What to check', 'Type', 'Min', 'Max', 'Unit', ''].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
        <tbody>
          {form.items.map((s, i) => (
            <tr key={i}>
              <td style={{ ...S.td, width: 30 }}>{i + 1}</td>
              <td style={S.td}><input style={S.inp} disabled={readOnly} value={s.criteria || ''} onChange={e => setStep(i, 'criteria', e.target.value)} /></td>
              <td style={{ ...S.td, width: 130 }}>
                <select style={S.inp} disabled={readOnly} value={s.measurement_type || 'pass_fail'} onChange={e => setStep(i, 'measurement_type', e.target.value)}>
                  <option value="pass_fail">Pass / fail</option><option value="numeric">Measured value</option>
                </select>
              </td>
              {['min', 'max'].map(k => (
                <td key={k} style={{ ...S.td, width: 90 }}><input type="number" step="any" style={S.inp} disabled={readOnly || s.measurement_type !== 'numeric'} value={s[k] ?? ''} onChange={e => setStep(i, k, e.target.value)} /></td>
              ))}
              <td style={{ ...S.td, width: 80 }}><input style={S.inp} disabled={readOnly || s.measurement_type !== 'numeric'} value={s.unit ?? ''} onChange={e => setStep(i, 'unit', e.target.value)} /></td>
              <td style={{ ...S.td, whiteSpace: 'nowrap' }}>
                {!readOnly && <>
                  <button type="button" className="pulse-btn-secondary" style={{ padding: '2px 6px' }} onClick={() => move(i, -1)} title="Move up">↑</button>{' '}
                  <button type="button" className="pulse-btn-secondary" style={{ padding: '2px 6px' }} onClick={() => move(i, 1)} title="Move down">↓</button>{' '}
                  <button type="button" className="pulse-btn-secondary" style={{ padding: '2px 6px' }} onClick={() => setForm(p => ({ ...p, items: p.items.filter((_, j) => j !== i) }))} title="Remove"><Trash2 size={12} /></button>
                </>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!readOnly && <button type="button" className="pulse-btn-secondary" style={{ marginTop: 8 }} onClick={() => setForm(p => ({ ...p, items: [...p.items, { criteria: '', measurement_type: 'pass_fail' }] }))}><Plus size={12} /> Add check</button>}
    </RecordDialog>
  );
}

/* ── sampling plans ──────────────────────────────────────────────────────── */
function SamplingPlans() {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [rows, loading, load] = useList('/quality/sampling-plans?include_inactive=1');
  const [edit, setEdit] = useState(null);
  const [lot, setLot] = useState(500);
  const [preview, setPreview] = useState({});
  useEffect(() => {
    let live = true;
    Promise.all(rows.map(p => api.get(`/quality/sampling-plans/${p.id}/preview`, { params: { lot_qty: lot } }).then(r => [p.id, r.data?.data]).catch(() => [p.id, null])))
      .then(list => { if (live) setPreview(Object.fromEntries(list)); });
    return () => { live = false; };
  }, [rows, lot]);
  const save = async (form) => {
    try {
      const body = { name: form.name, method: form.method, aql: form.aql, inspection_level: form.inspection_level, sample_percent: form.sample_percent,
        fixed_sample: form.fixed_sample, accept_number: form.accept_number, rules: form.rules, notes: form.notes, active: form.active };
      if (form.id) await api.put(`/quality/sampling-plans/${form.id}`, body); else await api.post('/quality/sampling-plans', body);
      toast.success('Sampling plan saved'); invalidateLookups(); setEdit(null); load();
    } catch (e) { toast.error(errText(e, 'Could not save')); }
  };
  const retire = async (p) => {
    if (!window.confirm(`Retire "${p.name}"?`)) return;
    try { await api.delete(`/quality/sampling-plans/${p.id}`); toast.success('Retired'); invalidateLookups(); setEdit(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not retire')); }
  };
  return (
    <>
      <div style={S.bar}>
        <span style={S.muted}>Preview for a lot of</span>
        <input type="number" min="1" style={{ ...S.inp, width: 110 }} value={lot} onChange={e => setLot(e.target.value)} />
        <span style={S.muted}>pieces</span>
        <div style={{ flex: 1 }} />
        {!readOnly && <button className="pulse-btn-primary" onClick={() => setEdit({ name: '', method: 'percent', sample_percent: 10, accept_number: 0, rules: [], active: true })}><Plus size={13} /> New sampling plan</button>}
      </div>
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Plan', 'Method', `Sample of ${fmtN(lot)}`, 'Accept ≤', 'Reject ≥', 'Used by', 'Owner', 'State'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
          <tbody>
            {(loading || !rows.length) && <EmptyRow cols={8} loading={loading} />}
            {!loading && rows.map(p => (
              <tr key={p.id} {...rowOpen(() => setEdit({ ...p, rules: (p.rules || []).map(r => ({ ...r })) }))}>
                <td style={{ ...S.td, fontWeight: 600 }}>{p.name}{p.notes ? <div style={S.muted}>{p.notes}</div> : null}</td>
                <td style={S.td}>{METHOD_LABEL[p.method] || p.method}</td>
                <td style={S.td}>{fmtN(preview[p.id]?.sample)}</td>
                <td style={S.td}>{preview[p.id]?.accept ?? '—'}</td>
                <td style={S.td}>{preview[p.id]?.reject ?? '—'}</td>
                <td style={S.td}>{fmtN(p.plan_count)} plans</td>
                <td style={S.td}>{p.is_standard ? 'Standard (read-only)' : 'Company'}</td>
                <td style={S.td}><Chip value={p.active === false ? 'retired' : 'active'} map={{ active: 'good', retired: 'muted' }} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {edit && <SamplingEditor value={edit} readOnly={readOnly || edit.is_standard} onClose={() => setEdit(null)} onSave={save} onRetire={retire} />}
    </>
  );
}

function SamplingEditor({ value, readOnly, onClose, onSave, onRetire }) {
  const [form, setForm] = useState(value);
  const set = (k, v) => setForm(p => ({ ...p, [k]: v }));
  const setRule = (i, k, v) => setForm(p => ({ ...p, rules: p.rules.map((r, j) => (j === i ? { ...r, [k]: v } : r)) }));
  return (
    <RecordDialog width={760} title={form.id ? form.name : 'New sampling plan'} subtitle={value.is_standard ? 'Standard plan — copy it as a company plan to change it.' : null}
      onClose={onClose} fields={[]}
      actions={(
        <>
          {value.is_standard && <button className="pulse-btn-secondary" onClick={() => onSave({ ...form, id: null, name: `${form.name} (copy)` })}>Copy as company plan</button>}
          {!readOnly && form.id && <button className="pulse-btn-secondary" onClick={() => onRetire(form)}>Retire</button>}
          <button className="pulse-btn-secondary" onClick={onClose}>Close</button>
          {!readOnly && <button className="pulse-btn-primary" onClick={() => onSave(form)}>Save</button>}
        </>
      )}>
      <div style={S.grid3}>
        <Field label="Name *" span={2}><input style={S.inp} disabled={readOnly} value={form.name} onChange={e => set('name', e.target.value)} /></Field>
        <Field label="Method *">
          <select style={S.inp} disabled={readOnly} value={form.method} onChange={e => set('method', e.target.value)}>
            {Object.entries(METHOD_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        {form.method === 'percent' && <Field label="Sample %"><input type="number" min="0" max="100" step="any" style={S.inp} disabled={readOnly} value={form.sample_percent ?? ''} onChange={e => set('sample_percent', e.target.value)} /></Field>}
        {form.method === 'fixed' && <Field label="Sample size"><input type="number" min="1" style={S.inp} disabled={readOnly} value={form.fixed_sample ?? ''} onChange={e => set('fixed_sample', e.target.value)} /></Field>}
        {form.method !== 'aql' && <Field label="Accept number" hint="Lot accepted with this many defectives or fewer"><input type="number" min="0" style={S.inp} disabled={readOnly} value={form.accept_number ?? 0} onChange={e => set('accept_number', e.target.value)} /></Field>}
        {form.method === 'aql' && <Field label="AQL"><input type="number" step="any" style={S.inp} disabled={readOnly} value={form.aql ?? ''} onChange={e => set('aql', e.target.value)} /></Field>}
        {form.method === 'aql' && <Field label="Inspection level"><input style={S.inp} disabled={readOnly} value={form.inspection_level ?? ''} placeholder="e.g. General II" onChange={e => set('inspection_level', e.target.value)} /></Field>}
      </div>
      <Field label="Notes"><input style={S.inp} disabled={readOnly} value={form.notes || ''} onChange={e => set('notes', e.target.value)} /></Field>
      {form.method === 'aql' && (
        <>
          <div style={{ marginTop: 14, fontWeight: 600, fontSize: 13 }}>Lot size → sample, accept, reject</div>
          <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 6 }}>
            <thead><tr>{['Lot from', 'Lot to', 'Sample', 'Accept ≤', 'Reject ≥', ''].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
            <tbody>
              {form.rules.map((r, i) => (
                <tr key={i}>
                  {['lot_from', 'lot_to', 'sample', 'accept', 'reject'].map(k => (
                    <td key={k} style={S.td}><input type="number" min="0" style={S.inp} disabled={readOnly} value={r[k] ?? ''} placeholder={k === 'lot_to' ? 'and above' : ''} onChange={e => setRule(i, k, e.target.value)} /></td>
                  ))}
                  <td style={S.td}>{!readOnly && <button type="button" className="pulse-btn-secondary" style={{ padding: '2px 6px' }} onClick={() => setForm(p => ({ ...p, rules: p.rules.filter((_, j) => j !== i) }))}><Trash2 size={12} /></button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!readOnly && <button type="button" className="pulse-btn-secondary" style={{ marginTop: 8 }} onClick={() => setForm(p => ({ ...p, rules: [...p.rules, { lot_from: '', lot_to: '', sample: '', accept: 0, reject: 1 }] }))}><Plus size={12} /> Add row</button>}
        </>
      )}
    </RecordDialog>
  );
}

/* ── inspection plans ────────────────────────────────────────────────────── */
function InspectionPlans() {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [lookups] = useQualityLookups();
  const [rows, loading, load] = useList('/quality/inspection-plans?include_inactive=1');
  const [edit, setEdit] = useState(null);
  const f = useListFilters(rows, {
    search: r => [r.item_name, r.item_code, r.vendor_name, r.checklist_name, r.notes],
    selects: [
      { key: 'stage', label: 'Stage', plural: 'stages', get: r => r.stage, labelOf: v => STAGE_LABEL[v] || v },
      { key: 'vendor', label: 'Supplier', plural: 'suppliers', get: r => r.vendor_name },
    ],
  });
  const save = async () => {
    try {
      const body = Object.fromEntries(['stage', 'item_id', 'vendor_id', 'checklist_id', 'sampling_plan_id', 'mandatory', 'notes', 'active'].map(k => [k, edit[k] === '' ? null : edit[k]]));
      if (edit.id) await api.put(`/quality/inspection-plans/${edit.id}`, body); else await api.post('/quality/inspection-plans', body);
      toast.success('Inspection plan saved'); setEdit(null); load();
    } catch (e) { toast.error(errText(e, 'Could not save')); }
  };
  const retire = async () => {
    if (!window.confirm('Retire this inspection plan?')) return;
    try { await api.delete(`/quality/inspection-plans/${edit.id}`); toast.success('Retired'); setEdit(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not retire')); }
  };
  const checklists = edit ? lookups.checklists.filter(c => c.type === edit.stage) : [];
  return (
    <>
      <p style={{ ...S.muted, marginTop: 0 }}>A plan tells the Inspection Center which checklist and sampling plan to use. The most specific plan wins: item + supplier, then item, then supplier, then the stage on its own.</p>
      <div style={S.bar}>
        <div style={{ flex: 1 }}><ListFilters f={f} placeholder="Search item, supplier, checklist…" /></div>
        {!readOnly && <button className="pulse-btn-primary" onClick={() => setEdit({ stage: 'IQC', item_id: '', vendor_id: '', checklist_id: '', sampling_plan_id: '', mandatory: true, notes: '', active: true })}><Plus size={13} /> New inspection plan</button>}
      </div>
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Stage', 'Item', 'Supplier', 'Checklist', 'Sampling plan', 'Mandatory', 'State'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
          <tbody>
            {(loading || !f.rows.length) && <EmptyRow cols={7} loading={loading} any={rows.length > 0} none="No inspection plans — every inspection uses the default sampling plan from Quality Settings." />}
            {!loading && f.rows.map(r => (
              <tr key={r.id} {...rowOpen(() => setEdit({ ...r }))}>
                <td style={S.td}>{STAGE_LABEL[r.stage]}</td>
                <td style={S.td}>{r.item_name ? `${r.item_code ? `${r.item_code} — ` : ''}${r.item_name}` : 'Any item'}</td>
                <td style={S.td}>{r.vendor_name || 'Any supplier'}</td>
                <td style={S.td}>{r.checklist_name || '—'}</td>
                <td style={S.td}>{r.sampling_plan_name || '—'}</td>
                <td style={S.td}>{r.mandatory ? 'Yes' : 'No'}</td>
                <td style={S.td}><Chip value={r.active === false ? 'retired' : 'active'} map={{ active: 'good', retired: 'muted' }} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {edit && (
        <RecordDialog width={720} title={edit.id ? 'Inspection plan' : 'New inspection plan'} onClose={() => setEdit(null)} fields={[]}
          actions={readOnly ? null : (
            <>
              {edit.id && edit.active !== false && <button className="pulse-btn-secondary" onClick={retire}>Retire</button>}
              <button className="pulse-btn-secondary" onClick={() => setEdit(null)}>Cancel</button>
              <button className="pulse-btn-primary" onClick={save}>Save</button>
            </>
          )}>
          <div style={S.grid2}>
            <Field label="Stage *">
              <select style={S.inp} disabled={readOnly} value={edit.stage} onChange={e => setEdit(p => ({ ...p, stage: e.target.value, checklist_id: '' }))}>
                {STAGES.map(s => <option key={s} value={s}>{STAGE_LABEL[s]}</option>)}
              </select>
            </Field>
            <Field label="Mandatory">
              <select style={S.inp} disabled={readOnly} value={edit.mandatory ? 'yes' : 'no'} onChange={e => setEdit(p => ({ ...p, mandatory: e.target.value === 'yes' }))}>
                <option value="yes">Yes — must be inspected</option><option value="no">No — recommended</option>
              </select>
            </Field>
            <Field label="Item (blank = any)"><PickList options={lookups.items} value={edit.item_id} onChange={id => setEdit(p => ({ ...p, item_id: id ?? '' }))} getLabel={itemLabel} getSub={itemSub} placeholder="Any item" /></Field>
            <Field label="Supplier (blank = any)"><PickList options={lookups.vendors} value={edit.vendor_id} onChange={id => setEdit(p => ({ ...p, vendor_id: id ?? '' }))} getLabel={vendorLabel} getSub={vendorSub} placeholder="Any supplier" /></Field>
            <Field label="Checklist"><PickList options={checklists} value={edit.checklist_id} onChange={id => setEdit(p => ({ ...p, checklist_id: id ?? '' }))} getLabel={c => c.name} placeholder={checklists.length ? 'Pick checklist…' : 'No checklist for this stage'} /></Field>
            <Field label="Sampling plan"><PickList options={lookups.sampling_plans} value={edit.sampling_plan_id} onChange={id => setEdit(p => ({ ...p, sampling_plan_id: id ?? '' }))} getLabel={p => p.name} placeholder="Pick plan…" /></Field>
          </div>
          <Field label="Notes"><input style={S.inp} disabled={readOnly} value={edit.notes || ''} onChange={e => setEdit(p => ({ ...p, notes: e.target.value }))} /></Field>
        </RecordDialog>
      )}
    </>
  );
}

/* ── dispatch QC requirements ────────────────────────────────────────────── */
function DispatchQc() {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [lookups] = useQualityLookups();
  const [rows, loading, load] = useList('/quality/qc-requirements');
  const [add, setAdd] = useState(null);
  const save = async () => {
    try {
      const body = { inspection: add.inspection, notes: add.notes || null };
      if (add.scope === 'item') body.item_id = add.item_id || null; else body.sales_order_id = add.sales_order_id || null;
      if (add.inspection === 'quality_test') body.test_name = add.test_name || null;
      await api.post('/quality/qc-requirements', body);
      toast.success('Requirement added'); setAdd(null); load();
    } catch (e) { toast.error(errText(e, 'Could not add')); }
  };
  const retire = async (r) => {
    if (!window.confirm('Stop requiring this before dispatch?')) return;
    try { await api.delete(`/quality/qc-requirements/${r.id}`); toast.success('Retired'); load(); }
    catch (e) { toast.error(errText(e, 'Could not retire')); }
  };
  return (
    <>
      <p style={{ ...S.muted, marginTop: 0 }}>The dispatch gate holds an order until every requirement here has a passed record: a passed FAT, or a passed parameter test with this name.</p>
      <div style={S.bar}>
        <div style={{ flex: 1 }} />
        {!readOnly && <button className="pulse-btn-primary" onClick={() => setAdd({ scope: 'item', item_id: '', sales_order_id: '', inspection: 'FAT', test_name: '', notes: '' })}><Plus size={13} /> Add requirement</button>}
      </div>
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Applies to', 'Needs', 'Test name', 'Notes', 'Since', ''].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
          <tbody>
            {(loading || !rows.length) && <EmptyRow cols={6} loading={loading} none="No dispatch requirements — dispatch is not held for inspections." />}
            {!loading && rows.map(r => (
              <tr key={r.id}>
                <td style={S.td}>{r.item_name ? `Product: ${r.item_name}` : `Order: ${r.order_number}`}</td>
                <td style={S.td}>{r.inspection === 'FAT' ? 'Passed FAT' : 'Passed parameter test'}</td>
                <td style={S.td}>{r.test_name || '—'}</td>
                <td style={S.td}>{r.notes || '—'}</td>
                <td style={S.td}>{fmtD(r.created_at)}</td>
                <td style={S.td}>{!readOnly && <button className="pulse-btn-secondary" onClick={() => retire(r)}>Retire</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {add && (
        <RecordDialog title="Dispatch QC requirement" onClose={() => setAdd(null)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setAdd(null)}>Cancel</button><button className="pulse-btn-primary" onClick={save}>Add</button></>}>
          <div style={S.grid2}>
            <Field label="Applies to">
              <select style={S.inp} value={add.scope} onChange={e => setAdd(p => ({ ...p, scope: e.target.value }))}><option value="item">A product (every order of it)</option><option value="order">One sales order</option></select>
            </Field>
            {add.scope === 'item'
              ? <Field label="Product *"><PickList options={lookups.items} value={add.item_id} onChange={id => setAdd(p => ({ ...p, item_id: id ?? '' }))} getLabel={itemLabel} getSub={itemSub} /></Field>
              : <Field label="Sales order *"><PickList options={lookups.sales_orders} value={add.sales_order_id} onChange={id => setAdd(p => ({ ...p, sales_order_id: id ?? '' }))} getLabel={s => s.order_number} /></Field>}
            <Field label="Needs">
              <select style={S.inp} value={add.inspection} onChange={e => setAdd(p => ({ ...p, inspection: e.target.value }))}><option value="FAT">A passed FAT</option><option value="quality_test">A passed parameter test</option></select>
            </Field>
            {add.inspection === 'quality_test' && <Field label="Test name"><input style={S.inp} value={add.test_name} onChange={e => setAdd(p => ({ ...p, test_name: e.target.value }))} /></Field>}
          </div>
          <Field label="Notes"><input style={S.inp} value={add.notes} onChange={e => setAdd(p => ({ ...p, notes: e.target.value }))} /></Field>
        </RecordDialog>
      )}
    </>
  );
}
