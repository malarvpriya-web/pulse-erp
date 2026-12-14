// frontend/src/features/quality/pages/QualityAudits.jsx
//
// Quality Audits (new 12 Dec 26) — internal, supplier, process, product and
// customer audits with their findings. A failed supplier audit counts against
// the supplier on the scorecard; a non-conformity finding can raise an NCR.
import { useCallback, useEffect, useState } from 'react';
import { ClipboardList, Plus, Download, CalendarClock, CheckCircle2, AlertTriangle, ListChecks } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen, SectionTitle } from '@/components/pulse-ui';
import ListFilters, { useListFilters } from '@/features/procurement/components/ListFilters';
import {
  S, Chip, Field, EmptyRow, PickList, RESULT_TONE, STATUS_TONE, fmtD, dateOnly, today, errText, exportRows, useQualityLookups,
  vendorLabel, vendorSub, empLabel,
} from '../components/qualityKit';

const TYPES = { internal: 'Internal', supplier: 'Supplier', process: 'Process', product: 'Product', customer: 'Customer' };
const STATUSES = ['planned', 'in_progress', 'completed', 'closed', 'cancelled'];
const FINDING = { major_nc: 'Major NC', minor_nc: 'Minor NC', observation: 'Observation', improvement: 'Improvement' };
const FINDING_TONE = { major_nc: 'bad', minor_nc: 'warn', observation: 'info', improvement: 'brand' };

export default function QualityAudits({ embedded = false, setPage }) {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [edit, setEdit] = useState(null);
  const [lookups] = useQualityLookups();

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/quality/audits'); setRows(r.data?.data || []); }
    catch (e) { toast.error(errText(e, 'Could not load audits')); }
    finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { load(); }, [load]);

  const f = useListFilters(rows, {
    search: r => [r.audit_no, r.title, r.vendor_name, r.department, r.auditors, r.standard_ref],
    selects: [
      { key: 'type', label: 'Type', plural: 'types', get: r => r.audit_type, labelOf: v => TYPES[v] || v },
      { key: 'status', label: 'Status', plural: 'statuses', get: r => r.status },
      { key: 'result', label: 'Result', plural: 'results', get: r => r.result },
      { key: 'vendor', label: 'Supplier', plural: 'suppliers', get: r => r.vendor_name },
    ],
    date: r => r.actual_date || r.planned_date,
  });
  const due = rows.filter(r => r.status === 'planned' && r.planned_date && dateOnly(r.planned_date) < today()).length;
  const openFindings = rows.reduce((a, r) => a + Number(r.findings_open || 0), 0);
  const done = rows.filter(r => ['completed', 'closed'].includes(r.status));

  const save = async () => {
    try {
      const body = Object.fromEntries(['audit_type', 'title', 'vendor_id', 'department', 'standard_ref', 'scope', 'lead_auditor_id', 'auditors',
        'planned_date', 'actual_date', 'status', 'result', 'score', 'summary'].map(k => [k, edit[k] === '' ? null : edit[k]]));
      const r = edit.id ? await api.put(`/quality/audits/${edit.id}`, body) : await api.post('/quality/audits', body);
      toast.success('Audit saved'); const id = r.data?.data?.id || edit.id; setEdit(null); load(); if (id) setOpenId(id);
    } catch (e) { toast.error(errText(e, 'Could not save')); }
  };

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={ClipboardList} eyebrow="Quality" title="Quality Audits"
        subtitle="Internal, supplier, process, product and customer audits — findings, NCRs and follow-up"
        actions={!readOnly ? <button className="plh-cta" onClick={() => setEdit({ audit_type: 'internal', title: '', status: 'planned', planned_date: today() })}><Plus size={14} /> Plan an audit</button> : null} />
    )}>
      <StatBand cols={4}>
        <Stat index={0} icon={CalendarClock} tone="info" label="Planned" value={rows.filter(r => r.status === 'planned').length} sub={due ? `${due} past their date` : 'none overdue'} />
        <Stat index={1} icon={CheckCircle2} tone="success" label="Completed" value={done.length} sub={`${done.filter(r => r.result === 'pass').length} passed`} />
        <Stat index={2} icon={AlertTriangle} tone="danger" label="Failed" value={rows.filter(r => r.result === 'fail').length} sub="result fail" />
        <Stat index={3} icon={ListChecks} tone="warning" label="Open findings" value={openFindings} sub="to close before the audit closes" />
      </StatBand>
      <div style={S.bar}>
        <div style={{ flex: 1 }}><ListFilters f={f} placeholder="Search audit, supplier, department…" /></div>
        <button className="pulse-btn-secondary" disabled={!f.rows.length} onClick={() => exportRows('quality_audits.csv', [
          ['Audit', 'audit_no'], ['Type', r => TYPES[r.audit_type]], ['Title', 'title'], ['Supplier', 'vendor_name'], ['Department', 'department'],
          ['Standard', 'standard_ref'], ['Planned', r => dateOnly(r.planned_date)], ['Done', r => dateOnly(r.actual_date)], ['Status', 'status'],
          ['Result', 'result'], ['Score', 'score'], ['Findings', 'findings_total'], ['Open findings', 'findings_open'],
        ], f.rows)}><Download size={13} /> CSV</button>
      </div>
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Audit', 'Type', 'Title', 'Supplier / area', 'Planned', 'Done', 'Findings', 'Score', 'Result', 'Status'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
          <tbody>
            {(loading || !f.rows.length) && <EmptyRow cols={10} loading={loading} any={rows.length > 0} none="No audits planned yet." />}
            {!loading && f.rows.map(r => (
              <tr key={r.id} {...rowOpen(() => setOpenId(r.id))}>
                <td style={{ ...S.td, fontWeight: 600, color: '#6B3FDB', whiteSpace: 'nowrap' }}>{r.audit_no}</td>
                <td style={S.td}>{TYPES[r.audit_type]}</td>
                <td style={S.td}>{r.title}</td>
                <td style={S.td}>{r.vendor_name || r.department || '—'}</td>
                <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(r.planned_date)}</td>
                <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(r.actual_date)}</td>
                <td style={S.td}>{Number(r.findings_total || 0)}{Number(r.findings_open) ? <span style={{ color: '#b91c1c' }}> ({r.findings_open} open)</span> : null}</td>
                <td style={S.td}>{r.score ?? '—'}</td>
                <td style={S.td}><Chip value={r.result} map={RESULT_TONE} /></td>
                <td style={S.td}><Chip value={r.status} map={STATUS_TONE} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {openId && <AuditDialog id={openId} readOnly={readOnly} lookups={lookups} setPage={setPage} onClose={() => setOpenId(null)} onChanged={load}
        onEdit={a => { setOpenId(null); setEdit({ ...a, planned_date: dateOnly(a.planned_date), actual_date: dateOnly(a.actual_date) }); }} />}
      {edit && (
        <RecordDialog width={760} title={edit.id ? `Edit ${edit.audit_no}` : 'Plan an audit'} onClose={() => setEdit(null)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setEdit(null)}>Cancel</button><button className="pulse-btn-primary" onClick={save}>Save</button></>}>
          <div style={S.grid3}>
            <Field label="Type *"><select style={S.inp} value={edit.audit_type} onChange={e => setEdit(p => ({ ...p, audit_type: e.target.value }))}>{Object.entries(TYPES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
            <Field label="Title *" span={2}><input style={S.inp} value={edit.title || ''} onChange={e => setEdit(p => ({ ...p, title: e.target.value }))} /></Field>
            {edit.audit_type === 'supplier'
              ? <Field label="Supplier *"><PickList options={lookups.vendors} value={edit.vendor_id ?? ''} onChange={id => setEdit(p => ({ ...p, vendor_id: id ?? '' }))} getLabel={vendorLabel} getSub={vendorSub} /></Field>
              : <Field label="Department / area"><input style={S.inp} value={edit.department || ''} onChange={e => setEdit(p => ({ ...p, department: e.target.value }))} /></Field>}
            <Field label="Standard / clause"><input style={S.inp} value={edit.standard_ref || ''} placeholder="e.g. ISO 9001:2015" onChange={e => setEdit(p => ({ ...p, standard_ref: e.target.value }))} /></Field>
            <Field label="Lead auditor"><PickList options={lookups.employees} value={edit.lead_auditor_id ?? ''} onChange={id => setEdit(p => ({ ...p, lead_auditor_id: id ?? '' }))} getLabel={empLabel} getSub={e => e.department} /></Field>
            <Field label="Audit team"><input style={S.inp} value={edit.auditors || ''} onChange={e => setEdit(p => ({ ...p, auditors: e.target.value }))} /></Field>
            <Field label="Planned date"><input type="date" style={S.inp} value={edit.planned_date || ''} onChange={e => setEdit(p => ({ ...p, planned_date: e.target.value }))} /></Field>
            <Field label="Date done"><input type="date" style={S.inp} value={edit.actual_date || ''} onChange={e => setEdit(p => ({ ...p, actual_date: e.target.value }))} /></Field>
            <Field label="Status"><select style={S.inp} value={edit.status || 'planned'} onChange={e => setEdit(p => ({ ...p, status: e.target.value }))}>{STATUSES.map(s => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}</select></Field>
            <Field label="Result"><select style={S.inp} value={edit.result || ''} onChange={e => setEdit(p => ({ ...p, result: e.target.value }))}><option value="">—</option><option value="pass">Pass</option><option value="conditional">Conditional</option><option value="fail">Fail</option></select></Field>
            <Field label="Score (0–100)"><input type="number" min="0" max="100" step="any" style={S.inp} value={edit.score ?? ''} onChange={e => setEdit(p => ({ ...p, score: e.target.value }))} /></Field>
          </div>
          <Field label="Scope"><textarea rows={2} style={S.inp} value={edit.scope || ''} onChange={e => setEdit(p => ({ ...p, scope: e.target.value }))} /></Field>
          <Field label="Summary"><textarea rows={2} style={S.inp} value={edit.summary || ''} onChange={e => setEdit(p => ({ ...p, summary: e.target.value }))} /></Field>
        </RecordDialog>
      )}
    </PageShell>
  );
}

function AuditDialog({ id, readOnly, lookups, setPage, onClose, onChanged, onEdit }) {
  const toast = useToast();
  const [a, setA] = useState(null);
  const [nf, setNf] = useState(null);
  const load = useCallback(async () => {
    try { const r = await api.get(`/quality/audits/${id}`); setA(r.data?.data); }
    catch (e) { toast.error(errText(e, 'Could not open the audit')); onClose(); }
  }, [id, toast, onClose]);
  useEffect(() => { load(); }, [load]);
  const act = async (fn, msg) => { try { await fn(); toast.success(msg); await load(); onChanged(); } catch (e) { toast.error(errText(e, 'Could not save')); } };
  if (!a) return null;
  const closed = a.status === 'closed' || a.status === 'cancelled';
  return (
    <RecordDialog width={860} title={`${a.audit_no} — ${a.title}`} subtitle={`${TYPES[a.audit_type]} audit${a.vendor_name ? ` · ${a.vendor_name}` : a.department ? ` · ${a.department}` : ''}`}
      badge={a.result ? a.result.toUpperCase() : a.status} onClose={onClose}
      fields={[['Standard', a.standard_ref || '—'], ['Lead auditor', a.lead_auditor_name || '—'], ['Team', a.auditors || '—'], ['Planned', fmtD(a.planned_date)],
        ['Done', fmtD(a.actual_date)], ['Score', a.score ?? '—'], ['Scope', a.scope || '—'], ['Summary', a.summary || '—']]}
      actions={readOnly ? null : (
        <>
          {!closed && a.status === 'completed' && <button className="pulse-btn-secondary" onClick={() => act(() => api.put(`/quality/audits/${a.id}`, { status: 'closed' }), 'Audit closed')}>Close audit</button>}
          {!closed && <button className="pulse-btn-secondary" onClick={() => setNf({ finding_type: 'minor_nc', clause: '', description: '', owner_id: '', due_date: '' })}><Plus size={12} /> Add finding</button>}
          <button className="pulse-btn-primary" onClick={() => onEdit(a)}>Edit</button>
        </>
      )}>
      <SectionTitle>Findings</SectionTitle>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr>{['Type', 'Clause', 'Finding', 'Owner', 'Due', 'NCR', 'Status', ''].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
        <tbody>
          {!(a.findings || []).length && <EmptyRow cols={8} none="No findings recorded." />}
          {(a.findings || []).map(fd => (
            <tr key={fd.id}>
              <td style={S.td}><Chip value={fd.finding_type} map={FINDING_TONE} label={FINDING[fd.finding_type]} /></td>
              <td style={S.td}>{fd.clause || '—'}</td>
              <td style={S.td}>{fd.description}</td>
              <td style={S.td}>{fd.owner_name || '—'}</td>
              <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(fd.due_date)}</td>
              <td style={S.td}>{fd.ncr_number ? <button className="pulse-btn-secondary" style={{ padding: '2px 8px' }} onClick={() => setPage?.('NCRManagement', { ncr: fd.ncr_id })}>{fd.ncr_number}</button> : '—'}</td>
              <td style={S.td}><Chip value={fd.status} map={STATUS_TONE} /></td>
              <td style={{ ...S.td, whiteSpace: 'nowrap' }}>
                {!readOnly && fd.status === 'open' && <>
                  {!fd.ncr_id && ['major_nc', 'minor_nc'].includes(fd.finding_type) && <button className="pulse-btn-secondary" style={{ padding: '2px 8px' }} onClick={() => act(() => api.post(`/quality/audit-findings/${fd.id}/raise-ncr`), 'NCR raised')}>Raise NCR</button>}{' '}
                  <button className="pulse-btn-secondary" style={{ padding: '2px 8px' }} onClick={() => act(() => api.put(`/quality/audit-findings/${fd.id}`, { status: 'closed' }), 'Finding closed')}>Close</button>
                </>}
                {!readOnly && fd.status === 'closed' && !closed && <button className="pulse-btn-secondary" style={{ padding: '2px 8px' }} onClick={() => act(() => api.put(`/quality/audit-findings/${fd.id}`, { status: 'open' }), 'Finding reopened')}>Reopen</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {nf && (
        <div style={{ border: '1px solid #ececf3', borderRadius: 10, padding: 12, marginTop: 12 }}>
          <div style={S.grid3}>
            <Field label="Type"><select style={S.inp} value={nf.finding_type} onChange={e => setNf(p => ({ ...p, finding_type: e.target.value }))}>{Object.entries(FINDING).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
            <Field label="Clause"><input style={S.inp} value={nf.clause} onChange={e => setNf(p => ({ ...p, clause: e.target.value }))} /></Field>
            <Field label="Due"><input type="date" style={S.inp} value={nf.due_date} onChange={e => setNf(p => ({ ...p, due_date: e.target.value }))} /></Field>
            <Field label="Owner"><PickList options={lookups.employees} value={nf.owner_id} onChange={id => setNf(p => ({ ...p, owner_id: id ?? '' }))} getLabel={empLabel} /></Field>
            <Field label="Finding *" span={2}><input style={S.inp} value={nf.description} onChange={e => setNf(p => ({ ...p, description: e.target.value }))} /></Field>
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 }}>
            <button className="pulse-btn-secondary" onClick={() => setNf(null)}>Cancel</button>
            <button className="pulse-btn-primary" onClick={() => act(async () => {
              await api.post(`/quality/audits/${a.id}/findings`, Object.fromEntries(Object.entries(nf).map(([k, v]) => [k, v === '' ? null : v])));
              setNf(null);
            }, 'Finding added')}>Add finding</button>
          </div>
        </div>
      )}
    </RecordDialog>
  );
}
