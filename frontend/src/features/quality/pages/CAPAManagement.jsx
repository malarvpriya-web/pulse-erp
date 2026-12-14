// frontend/src/features/quality/pages/CAPAManagement.jsx
//
// CAPA Management (rebuilt 12 Dec 26): every CAPA belongs to an NCR (picked
// from a list), is editable until verified, opens on a row click, and can be
// filtered and exported. Verify rates effectiveness 1–5; an NCR closes only
// once its CAPAs are done (verified, when Quality Settings say so).
import { useCallback, useEffect, useState } from 'react';
import { Wrench, Plus, Download, ListTodo, PlayCircle, CheckCircle2, BadgeCheck, AlarmClock } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen } from '@/components/pulse-ui';
import ListFilters, { useListFilters } from '@/features/procurement/components/ListFilters';
import {
  S, Chip, Field, EmptyRow, PickList, STATUS_TONE, SEVERITY_TONE, fmtD, dateOnly, errText, downloadCsv, useQualityLookups, empLabel, ncrLabel,
} from '../components/qualityKit';

const TYPES = { corrective: 'Corrective', preventive: 'Preventive', improvement: 'Improvement' };
const deepLink = pp => pp?.capa || new URLSearchParams(window.location.search).get('capa');

export default function CAPAManagement({ embedded = false, pageParams, setPage }) {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [edit, setEdit] = useState(null);
  const [lookups] = useQualityLookups();
  const [openId, setOpenId] = useState(() => deepLink(pageParams));

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/quality/capa'); setRows(r.data?.data || []); }
    catch (e) { toast.error(errText(e, 'Failed to load CAPAs')); }
    finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!openId || !rows.length) return;
    const r = rows.find(x => String(x.id) === String(openId));
    if (r) setEdit(toForm(r));
    setOpenId(null);
  }, [openId, rows]);

  const f = useListFilters(rows, {
    search: r => [r.capa_number, r.description, r.ncr_number, r.ncr_title, r.employee_name, r.assigned_to, r.vendor_name, r.root_cause],
    selects: [
      { key: 'status', label: 'Status', plural: 'statuses', get: r => r.status },
      { key: 'type', label: 'Type', plural: 'types', get: r => r.action_type, labelOf: v => TYPES[v] || v },
      { key: 'owner', label: 'Owner', plural: 'owners', get: r => r.employee_name || r.assigned_to },
      { key: 'overdue', label: 'Due', plural: 'due states', get: r => (r.overdue ? 'overdue' : 'on time'), options: [{ value: 'overdue', label: 'Overdue' }, { value: 'on time', label: 'Not overdue' }] },
    ],
    date: r => r.due_date,
  });
  const by = s => rows.filter(r => r.status === s).length;

  const save = async () => {
    if (!edit.ncr_id) return toast.error('Choose the NCR this action answers');
    if (!String(edit.description || '').trim()) return toast.error('Describe the action');
    try {
      const keys = ['action_type', 'description', 'employee_id', 'verifier_id', 'due_date', 'root_cause', 'action_plan', 'verification_method'];
      const body = Object.fromEntries(keys.map(k => [k, edit[k] === '' ? null : edit[k]]));
      if (edit.id) await api.put(`/quality/capa/${edit.id}`, body); else await api.post('/quality/capa', { ...body, ncr_id: edit.ncr_id });
      toast.success('CAPA saved'); setEdit(null); load();
    } catch (e) { toast.error(errText(e, 'Could not save')); }
  };
  const act = async (fn, msg) => { try { await fn(); toast.success(msg); setEdit(null); load(); } catch (e) { toast.error(errText(e, 'Could not save')); } };
  const openNcrs = lookups.ncrs.filter(n => n.status !== 'closed');

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={Wrench} eyebrow="Quality" title="CAPA Management" subtitle="Corrective and preventive actions raised against NCRs — owners, due dates, verification"
        actions={(
          <>
            <button className="plh-cta plh-cta--ghost" onClick={() => downloadCsv('/quality/capa', 'capa_report.csv').catch(e => toast.error(errText(e, 'Export failed')))}><Download size={14} /> Export CSV</button>
            {!readOnly && <button className="plh-cta" onClick={() => setEdit({ action_type: 'corrective', ncr_id: '', description: '', employee_id: '', verifier_id: '', due_date: '' })}><Plus size={14} /> New CAPA</button>}
          </>
        )} />
    )}>
      <StatBand cols={5}>
        <Stat index={0} icon={ListTodo} tone="danger" label="Open" value={by('open')} sub="not started" />
        <Stat index={1} icon={PlayCircle} tone="info" label="In progress" value={by('in-progress')} />
        <Stat index={2} icon={CheckCircle2} tone="warning" label="Completed" value={by('completed')} sub="waiting for verification" />
        <Stat index={3} icon={BadgeCheck} tone="success" label="Verified" value={by('verified')} sub="effective, closed" />
        <Stat index={4} icon={AlarmClock} tone="danger" label="Overdue" value={rows.filter(r => r.overdue).length} sub="past the due date" />
      </StatBand>
      <ListFilters f={f} placeholder="Search CAPA, NCR, owner, supplier…" />
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['CAPA', 'NCR', 'Type', 'Action', 'Owner', 'Due', 'Status', 'Effectiveness'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
          <tbody>
            {(loading || !f.rows.length) && <EmptyRow cols={8} loading={loading} any={rows.length > 0} none="No CAPAs yet — raise one from an NCR." />}
            {!loading && f.rows.map(r => (
              <tr key={r.id} {...rowOpen(() => setEdit(toForm(r)))}>
                <td style={{ ...S.td, fontWeight: 600, color: '#6B3FDB', whiteSpace: 'nowrap' }}>{r.capa_number || `#${r.id}`}</td>
                <td style={S.td}>{r.ncr_number}<div style={S.muted}>{r.ncr_title}</div></td>
                <td style={S.td}>{TYPES[r.action_type] || r.action_type}</td>
                <td style={{ ...S.td, maxWidth: 320 }}>{r.description}</td>
                <td style={S.td}>{r.employee_name || r.assigned_to || '—'}</td>
                <td style={{ ...S.td, whiteSpace: 'nowrap', color: r.overdue ? '#b91c1c' : undefined, fontWeight: r.overdue ? 600 : 400 }}>{fmtD(r.due_date)}</td>
                <td style={S.td}><Chip value={r.status} map={STATUS_TONE} /></td>
                <td style={S.td}>{r.effectiveness_rating ? `${r.effectiveness_rating} / 5` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {edit && (
        <RecordDialog width={780} title={edit.id ? `${edit.capa_number || 'CAPA'} — ${edit.ncr_number}` : 'New CAPA'}
          subtitle={edit.id ? `${TYPES[edit.action_type]} · ${edit.status}${edit.verified_by_name ? ` · verified by ${edit.verified_by_name}` : ''}` : null}
          badge={edit.id ? edit.status : null} onClose={() => setEdit(null)} fields={[]}
          actions={(() => {
            const locked = readOnly || edit.status === 'verified';
            if (locked) return <button className="pulse-btn-secondary" onClick={() => setPage?.('NCRManagement', { ncr: edit.ncr_id })}>Open NCR</button>;
            return (
              <>
                {edit.id && <button className="pulse-btn-secondary" onClick={() => setPage?.('NCRManagement', { ncr: edit.ncr_id })}>Open NCR</button>}
                {edit.id && !['completed', 'verified'].includes(edit.status) && <button className="pulse-btn-secondary" onClick={() => window.confirm('Delete this CAPA?') && act(() => api.delete(`/quality/capa/${edit.id}`), 'Deleted')}>Delete</button>}
                {edit.id && edit.status === 'open' && <button className="pulse-btn-secondary" onClick={() => act(() => api.put(`/quality/capa/${edit.id}`, { status: 'in-progress' }), 'Started')}>Start</button>}
                {edit.id && ['open', 'in-progress'].includes(edit.status) && <button className="pulse-btn-secondary" onClick={() => act(() => api.put(`/quality/capa/${edit.id}`, { status: 'completed' }), 'Marked complete')}>Mark complete</button>}
                {edit.id && edit.status === 'completed' && <button className="pulse-btn-secondary" onClick={() => act(() => api.put(`/quality/capa/${edit.id}`, { status: 'in-progress' }), 'Reopened')}>Reopen</button>}
                {edit.id && edit.status === 'completed' && <button className="pulse-btn-secondary" onClick={() => {
                  const v = window.prompt('How effective was the action? Rate 1 (not at all) to 5 (fully).', '4');
                  if (v !== null) act(() => api.post(`/quality/capa/${edit.id}/verify`, { effectiveness_rating: Number(v) }), 'Verified');
                }}>Verify</button>}
                <button className="pulse-btn-primary" onClick={save}>Save</button>
              </>
            );
          })()}>
          {(() => {
            const locked = readOnly || edit.status === 'verified';
            const set = (k, v) => setEdit(p => ({ ...p, [k]: v }));
            return (
              <>
                <div style={S.grid3}>
                  <Field label="NCR *" span={2}>
                    {edit.id ? <div style={{ ...S.inp, background: '#f9fafb' }}>{edit.ncr_number} — {edit.ncr_title} <Chip value={edit.severity} map={SEVERITY_TONE} /></div>
                      : <PickList options={openNcrs} value={edit.ncr_id} onChange={id => set('ncr_id', id ?? '')} getLabel={ncrLabel} getSub={n => `${n.severity} · ${n.status}`} placeholder={openNcrs.length ? 'Pick the NCR…' : 'No open NCR'} />}
                  </Field>
                  <Field label="Type"><select style={S.inp} disabled={locked} value={edit.action_type} onChange={e => set('action_type', e.target.value)}>{Object.entries(TYPES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
                  <Field label="Owner"><PickList disabled={locked} options={lookups.employees} value={edit.employee_id} onChange={id => set('employee_id', id ?? '')} getLabel={empLabel} getSub={e => e.department} /></Field>
                  <Field label="Verifier"><PickList disabled={locked} options={lookups.employees} value={edit.verifier_id} onChange={id => set('verifier_id', id ?? '')} getLabel={empLabel} getSub={e => e.department} /></Field>
                  <Field label="Due date" hint={edit.id ? null : 'Blank = the default days from Quality Settings'}><input type="date" style={S.inp} disabled={locked} value={edit.due_date} onChange={e => set('due_date', e.target.value)} /></Field>
                </div>
                <Field label="Action *"><textarea rows={2} style={S.inp} disabled={locked} value={edit.description} onChange={e => set('description', e.target.value)} /></Field>
                <div style={S.grid2}>
                  <Field label="Root cause"><textarea rows={2} style={S.inp} disabled={locked} value={edit.root_cause || ''} onChange={e => set('root_cause', e.target.value)} /></Field>
                  <Field label="Action plan"><textarea rows={2} style={S.inp} disabled={locked} value={edit.action_plan || ''} onChange={e => set('action_plan', e.target.value)} /></Field>
                </div>
                <Field label="How effectiveness will be checked"><input style={S.inp} disabled={locked} value={edit.verification_method || ''} onChange={e => set('verification_method', e.target.value)} /></Field>
                {edit.id && <p style={{ ...S.muted, marginTop: 10 }}>Completed {fmtD(edit.completion_date)}{edit.effectiveness_rating ? ` · effectiveness ${edit.effectiveness_rating}/5` : ''}{edit.vendor_name ? ` · supplier ${edit.vendor_name}` : ''}</p>}
              </>
            );
          })()}
        </RecordDialog>
      )}
    </PageShell>
  );
}

function toForm(r) {
  return {
    ...r, employee_id: r.employee_id ?? '', verifier_id: r.verifier_id ?? '', due_date: dateOnly(r.due_date),
    root_cause: r.root_cause || '', action_plan: r.action_plan || '', verification_method: r.verification_method || '',
  };
}
