// frontend/src/features/quality/pages/NCRManagement.jsx
//
// NCR Management (rebuilt 12 Dec 26): every field editable until the NCR is
// closed, supplier / GRN / PO / project picked from lists, CAPAs raised and
// tracked inside the NCR, filters on every column that matters, and the CSV
// export downloaded with the login (the old <a href> got a 401).
import { useCallback, useEffect, useState } from 'react';
import { ShieldAlert, FileWarning, Search, CheckCircle2, AlertOctagon, Clock, Plus, Download } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import DraftAssistButton from '@/components/ai/DraftAssistButton';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen, SectionTitle } from '@/components/pulse-ui';
import ListFilters, { useListFilters } from '@/features/procurement/components/ListFilters';
import {
  S, Chip, Field, EmptyRow, PickList, SEVERITY_TONE, STATUS_TONE, fmtD, fmtN, errText, downloadCsv, useQualityLookups, invalidateLookups,
  vendorLabel, vendorSub, grnLabel, grnSub, poLabel, poSub, projectLabel, empLabel,
} from '../components/qualityKit';

const SEVERITIES = ['critical', 'major', 'minor'];
const SOURCES = ['quality', 'procurement', 'production', 'service'];
const DISPOSITIONS = { 'use-as-is': 'Use as is (accept into stock)', rework: 'Rework', 'return-to-vendor': 'Return to vendor', scrap: 'Scrap', 're-inspect': 'Re-inspect' };
const deepLink = (pageParams) => pageParams?.ncr || new URLSearchParams(window.location.search).get('ncr');

export default function NCRManagement({ embedded = false, pageParams, setPage }) {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [openId, setOpenId] = useState(() => deepLink(pageParams));
  const [edit, setEdit] = useState(null);
  const [lookups] = useQualityLookups();

  // ?new=1&vendor=<id> opens "Raise NCR" with that supplier picked (Vendor 360 →
  // "Raise NCR", 14 Dec 26). Once only; the params are stripped afterwards.
  useEffect(() => {
    if (readOnly) return;
    const sp = new URLSearchParams(window.location.search);
    if ((pageParams?.new ?? sp.get('new')) !== '1') return;
    const vendorId = Number(pageParams?.vendor ?? sp.get('vendor')) || '';
    setEdit({ title: '', description: '', severity: 'major', source: vendorId ? 'procurement' : 'quality', type: 'general', vendor_id: vendorId });
    ['new', 'vendor'].forEach(k => sp.delete(k));
    const qs = sp.toString();
    window.history.replaceState(window.history.state, '', window.location.pathname + (qs ? `?${qs}` : ''));
  }, [readOnly]); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/quality/ncr', { params: { limit: 2000 } }); setRows(r.data?.data || []); }
    catch (e) { toast.error(errText(e, 'Failed to load NCRs')); }
    finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { load(); }, [load]);

  const f = useListFilters(rows, {
    search: r => [r.ncr_number, r.title, r.description, r.vendor_name, r.grn_number, r.po_number, r.project_name, r.defect_type, r.detected_by],
    selects: [
      { key: 'status', label: 'Status', plural: 'statuses', get: r => r.status },
      { key: 'severity', label: 'Severity', plural: 'severities', get: r => r.severity },
      { key: 'source', label: 'Source', plural: 'sources', get: r => r.source },
      { key: 'vendor', label: 'Supplier', plural: 'suppliers', get: r => r.vendor_name },
    ],
    date: r => r.created_at,
  });
  const shown = f.rows;
  const open = shown.filter(n => n.status === 'open').length;
  const review = shown.filter(n => ['under-review', 'resolved'].includes(n.status)).length;
  const closed = shown.filter(n => n.status === 'closed').length;
  const critical = shown.filter(n => n.severity === 'critical' && n.status !== 'closed').length;
  const openAges = shown.filter(n => n.days_open != null);
  const avgAge = openAges.length ? Math.round(openAges.reduce((s, n) => s + Number(n.days_open), 0) / openAges.length) : 0;

  const save = async () => {
    if (!String(edit.title || '').trim()) return toast.error('Title is required');
    try {
      const keys = ['title', 'description', 'severity', 'source', 'type', 'vendor_id', 'grn_id', 'po_id', 'project_id', 'defect_type', 'quantity_rejected', 'detected_by', 'containment_action', 'root_cause'];
      const body = Object.fromEntries(keys.map(k => [k, edit[k] === '' ? null : edit[k]]).filter(([, v]) => v !== undefined));
      const r = edit.id ? await api.put(`/quality/ncr/${edit.id}`, body) : await api.post('/quality/ncr', body);
      toast.success(edit.id ? 'NCR updated' : 'NCR raised'); invalidateLookups();
      const id = r.data?.data?.id || edit.id; setEdit(null); load(); if (id) setOpenId(id);
    } catch (e) { toast.error(errText(e, 'Could not save')); }
  };

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={ShieldAlert} eyebrow="Quality" title="NCR Management"
        subtitle="Non-conformance reports from inspection, procurement, production, service and audits"
        meta={[{ value: rows.length, label: 'NCRs' }, { value: critical, label: 'critical open', tone: critical ? 'bad' : 'good' }, { value: `${avgAge}d`, label: 'avg age open', tone: avgAge > 14 ? 'warn' : 'good' }]}
        actions={(
          <>
            <button className="plh-cta plh-cta--ghost" onClick={() => downloadCsv('/quality/ncr', 'ncr_report.csv').catch(e => toast.error(errText(e, 'Export failed')))}><Download size={14} /> Export CSV</button>
            {!readOnly && <button className="plh-cta" onClick={() => setEdit({ title: '', description: '', severity: 'major', source: 'quality', type: 'general' })}><Plus size={14} /> Raise NCR</button>}
          </>
        )} />
    )}>
      <StatBand cols={5}>
        <Stat index={0} icon={FileWarning} tone="danger" label="Open" value={open} sub="awaiting containment / root cause" />
        <Stat index={1} icon={Search} tone="warning" label="Under review" value={review} sub="approved or resolved, not closed" />
        <Stat index={2} icon={CheckCircle2} tone="success" label="Closed" value={closed} sub={`${shown.length ? Math.round((closed * 100) / shown.length) : 0}% of those shown`} />
        <Stat index={3} icon={AlertOctagon} tone="danger" label="Critical open" value={critical} sub="highest severity" />
        <Stat index={4} icon={Clock} tone="info" label="Avg days open" value={avgAge} sub="NCRs not yet closed" />
      </StatBand>
      <ListFilters f={f} placeholder="Search NCR, title, supplier, GRN, project…" />
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['NCR', 'Raised', 'Title', 'Severity', 'Source', 'Supplier / link', 'Qty', 'Status', 'Days open', 'CAPAs'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
          <tbody>
            {(loading || !shown.length) && <EmptyRow cols={10} loading={loading} any={rows.length > 0} none="No NCRs raised." />}
            {!loading && shown.map(n => (
              <tr key={n.id} {...rowOpen(() => setOpenId(n.id))}>
                <td style={{ ...S.td, fontWeight: 700, color: '#6B3FDB', whiteSpace: 'nowrap' }}>{n.ncr_number}</td>
                <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(n.created_at)}</td>
                <td style={{ ...S.td, maxWidth: 280 }}>{n.title}</td>
                <td style={S.td}><Chip value={n.severity} map={SEVERITY_TONE} /></td>
                <td style={S.td}>{n.source}</td>
                <td style={S.td}>{[n.vendor_name, n.grn_number || n.po_number, n.project_name].filter(Boolean).join(' · ') || '—'}</td>
                <td style={S.td}>{n.quantity_rejected != null ? fmtN(n.quantity_rejected, 3) : '—'}</td>
                <td style={S.td}><Chip value={n.status} map={STATUS_TONE} /></td>
                <td style={{ ...S.td, color: n.days_open > 30 ? '#b91c1c' : undefined }}>{n.days_open ?? '—'}</td>
                <td style={S.td}>{n.capa_count ? `${n.capa_closed}/${n.capa_count} done` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {openId && <NcrDialog id={openId} readOnly={readOnly} lookups={lookups} setPage={setPage} onClose={() => setOpenId(null)} onChanged={load} onEdit={n => { setOpenId(null); setEdit({ ...n }); }} />}
      {edit && (
        <RecordDialog width={780} title={edit.id ? `Edit ${edit.ncr_number}` : 'Raise NCR'} onClose={() => setEdit(null)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setEdit(null)}>Cancel</button><button className="pulse-btn-primary" onClick={save}>{edit.id ? 'Save' : 'Raise NCR'}</button></>}>
          <Field label="Title *"><input style={S.inp} value={edit.title || ''} onChange={e => setEdit(p => ({ ...p, title: e.target.value }))} /></Field>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
            <span style={S.lbl}>Description</span>
            <DraftAssistButton disabled={!edit.title}
              prompt={`Draft a factual, professional non-conformance description (2-3 sentences) for a quality NCR titled "${edit.title}", severity ${edit.severity}, detected in ${edit.source}. Do not invent specific measurements, quantities, or dates that weren't given.`}
              onDraft={text => setEdit(p => ({ ...p, description: text }))} />
          </div>
          <textarea rows={3} style={S.inp} value={edit.description || ''} onChange={e => setEdit(p => ({ ...p, description: e.target.value }))} />
          <div style={S.grid3}>
            <Field label="Severity"><select style={S.inp} value={edit.severity} onChange={e => setEdit(p => ({ ...p, severity: e.target.value }))}>{SEVERITIES.map(s => <option key={s} value={s}>{s}</option>)}</select></Field>
            <Field label="Source"><select style={S.inp} value={edit.source} onChange={e => setEdit(p => ({ ...p, source: e.target.value }))}>{SOURCES.map(s => <option key={s} value={s}>{s}</option>)}</select></Field>
            <Field label="Detected by"><PickList freeText textValue={edit.detected_by || ''} options={lookups.employees} value={null} getKey={e => e.name} onChange={(id, e, label) => setEdit(p => ({ ...p, detected_by: e?.name || label || id || '' }))} getLabel={empLabel} placeholder="Name…" /></Field>
            <Field label="Supplier"><PickList options={lookups.vendors} value={edit.vendor_id ?? ''} onChange={id => setEdit(p => ({ ...p, vendor_id: id ?? '' }))} getLabel={vendorLabel} getSub={vendorSub} /></Field>
            <Field label="GRN"><PickList options={lookups.grns} value={edit.grn_id ?? ''} onChange={(id, g) => setEdit(p => ({ ...p, grn_id: id ?? '', vendor_id: g?.vendor_id ?? p.vendor_id, po_id: g?.po_id ?? p.po_id }))} getLabel={grnLabel} getSub={grnSub} /></Field>
            <Field label="Purchase order"><PickList options={lookups.purchase_orders} value={edit.po_id ?? ''} onChange={(id, po) => setEdit(p => ({ ...p, po_id: id ?? '', vendor_id: po?.vendor_id ?? p.vendor_id }))} getLabel={poLabel} getSub={poSub} /></Field>
            <Field label="Project"><PickList options={lookups.projects} value={edit.project_id ?? ''} onChange={id => setEdit(p => ({ ...p, project_id: id ?? '' }))} getLabel={projectLabel} getSub={p => p.customer_name} /></Field>
            <Field label="Defect type"><input style={S.inp} value={edit.defect_type || ''} onChange={e => setEdit(p => ({ ...p, defect_type: e.target.value }))} /></Field>
            <Field label="Quantity affected"><input type="number" min="0" step="any" style={S.inp} value={edit.quantity_rejected ?? ''} onChange={e => setEdit(p => ({ ...p, quantity_rejected: e.target.value }))} /></Field>
          </div>
          <Field label="Containment action"><textarea rows={2} style={S.inp} value={edit.containment_action || ''} onChange={e => setEdit(p => ({ ...p, containment_action: e.target.value }))} /></Field>
          {edit.id && <Field label="Root cause"><textarea rows={2} style={S.inp} value={edit.root_cause || ''} onChange={e => setEdit(p => ({ ...p, root_cause: e.target.value }))} /></Field>}
        </RecordDialog>
      )}
    </PageShell>
  );
}

function NcrDialog({ id, readOnly, lookups, setPage, onClose, onChanged, onEdit }) {
  const toast = useToast();
  const [n, setN] = useState(null);
  const [form, setForm] = useState({});
  const [capa, setCapa] = useState(null);
  const load = useCallback(async () => {
    try {
      const r = await api.get(`/quality/ncr/${id}`); const x = r.data?.data; setN(x);
      setForm({ containment_action: x.containment_action || '', root_cause: x.root_cause || '', disposition: x.disposition || '' });
    } catch (e) { toast.error(errText(e, 'Could not open the NCR')); onClose(); }
  }, [id, toast, onClose]);
  useEffect(() => { load(); }, [load]);
  const act = async (fn, msg) => { try { await fn(); toast.success(msg); await load(); onChanged(); } catch (e) { toast.error(errText(e, 'Could not save')); } };
  if (!n) return null;
  const isClosed = n.status === 'closed';
  const canAct = !readOnly && !isClosed;

  return (
    <RecordDialog width={860} title={`${n.ncr_number} — ${n.title}`} subtitle={[n.source, n.vendor_name, n.grn_number, n.po_number, n.project_name].filter(Boolean).join(' · ')}
      badge={n.status} onClose={onClose}
      fields={[['Severity', n.severity], ['Raised', fmtD(n.created_at)], ['Detected by', n.detected_by || '—'], ['Days open', n.days_open ?? '—'],
        ['Defect type', n.defect_type || '—'], ['Quantity affected', n.quantity_rejected != null ? fmtN(n.quantity_rejected, 3) : '—'],
        ['Approved by', n.approved_by_name ? `${n.approved_by_name} (${fmtD(n.approved_at)})` : '—'], ['Disposition', DISPOSITIONS[n.disposition] || '—'],
        ['Inspections', (n.inspections || []).map(i => i.inspection_no).join(', ') || '—'], ['Description', n.description || '—']]}
      actions={canAct ? (
        <>
          <button className="pulse-btn-secondary" onClick={() => act(() => api.put(`/quality/ncr/${n.id}`, { containment_action: form.containment_action, root_cause: form.root_cause }), 'Saved')}>Save notes</button>
          {n.status === 'open' && <button className="pulse-btn-secondary" onClick={() => act(() => api.post(`/quality/ncr/${n.id}/approve`, { containment_action: form.containment_action || undefined, root_cause: form.root_cause || undefined }), 'Approved for review')}>Approve</button>}
          {n.status !== 'resolved' && <button className="pulse-btn-secondary" onClick={() => act(() => api.patch(`/quality/ncr/${n.id}/resolve`, { resolution: form.root_cause || undefined }), 'Marked resolved')}>Mark resolved</button>}
          <button className="pulse-btn-secondary" onClick={() => onEdit(n)}>Edit details</button>
          <button className="pulse-btn-primary" onClick={() => {
            if (!form.disposition) return toast.error('Choose the disposition to close the NCR');
            act(() => api.post(`/quality/ncr/${n.id}/close`, { disposition: form.disposition, root_cause: form.root_cause || undefined }), 'NCR closed');
          }}>Close NCR</button>
        </>
      ) : null}>
      <div style={S.grid2}>
        <Field label="Containment action"><textarea rows={2} style={S.inp} disabled={!canAct} value={form.containment_action} onChange={e => setForm(p => ({ ...p, containment_action: e.target.value }))} /></Field>
        <Field label="Root cause"><textarea rows={2} style={S.inp} disabled={!canAct} value={form.root_cause} onChange={e => setForm(p => ({ ...p, root_cause: e.target.value }))} placeholder="5-Why / fishbone…" /></Field>
        <Field label="Disposition (needed to close)">
          <select style={S.inp} disabled={!canAct} value={form.disposition} onChange={e => setForm(p => ({ ...p, disposition: e.target.value }))}>
            <option value="">Choose…</option>{Object.entries(DISPOSITIONS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
      </div>

      <SectionTitle>Corrective &amp; preventive actions</SectionTitle>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr>{['CAPA', 'Type', 'Action', 'Owner', 'Due', 'Status'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
        <tbody>
          {!(n.capas || []).length && <EmptyRow cols={6} none="No CAPA yet." />}
          {(n.capas || []).map(c => (
            <tr key={c.id} {...rowOpen(() => setPage?.('CAPAManagement', { capa: c.id }))}>
              <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{c.capa_number || `#${c.id}`}</td>
              <td style={S.td}>{c.action_type}</td>
              <td style={S.td}>{c.description}</td>
              <td style={S.td}>{c.employee_name || c.assigned_to || '—'}</td>
              <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(c.due_date)}</td>
              <td style={S.td}><Chip value={c.status} map={STATUS_TONE} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      {canAct && !capa && <button className="pulse-btn-secondary" style={{ marginTop: 8 }} onClick={() => setCapa({ action_type: 'corrective', description: '', employee_id: '', due_date: '' })}><Plus size={12} /> Add CAPA</button>}
      {capa && (
        <div style={{ border: '1px solid #ececf3', borderRadius: 10, padding: 12, marginTop: 10 }}>
          <div style={S.grid3}>
            <Field label="Type"><select style={S.inp} value={capa.action_type} onChange={e => setCapa(p => ({ ...p, action_type: e.target.value }))}><option value="corrective">Corrective</option><option value="preventive">Preventive</option><option value="improvement">Improvement</option></select></Field>
            <Field label="Owner"><PickList options={lookups.employees} value={capa.employee_id} onChange={id => setCapa(p => ({ ...p, employee_id: id ?? '' }))} getLabel={empLabel} getSub={e => e.department} /></Field>
            <Field label="Due (blank = settings default)"><input type="date" style={S.inp} value={capa.due_date} onChange={e => setCapa(p => ({ ...p, due_date: e.target.value }))} /></Field>
            <Field label="Action *" span={3}><input style={S.inp} value={capa.description} onChange={e => setCapa(p => ({ ...p, description: e.target.value }))} /></Field>
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 }}>
            <button className="pulse-btn-secondary" onClick={() => setCapa(null)}>Cancel</button>
            <button className="pulse-btn-primary" onClick={() => {
              if (!capa.description.trim()) return toast.error('Describe the action');
              act(async () => { await api.post('/quality/capa', { ncr_id: n.id, ...Object.fromEntries(Object.entries(capa).map(([k, v]) => [k, v === '' ? null : v])) }); setCapa(null); }, 'CAPA added');
            }}>Add CAPA</button>
          </div>
        </div>
      )}
    </RecordDialog>
  );
}
