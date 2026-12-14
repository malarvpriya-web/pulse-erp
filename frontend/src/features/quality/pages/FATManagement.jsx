// frontend/src/features/quality/pages/FATManagement.jsx
//
// FAT / SAT (rebuilt 12 Dec 26) — the ONE place factory and site acceptance
// tests are recorded (test_runs). Projects → FAT / SAT tabs render this same
// page filtered to the project; the old project FAT/SAT trackers are views of
// these records. A run carries readings, punch points and the customer's
// acceptance; the dispatch gate and project lifecycle read the result.
import { useCallback, useEffect, useState } from 'react';
import { ClipboardCheck, Plus, CheckCircle2, XCircle, Hourglass, ListChecks, Download } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen, SectionTitle } from '@/components/pulse-ui';
import ListFilters, { useListFilters } from '@/features/procurement/components/ListFilters';
import {
  S, Chip, Field, Tabs, EmptyRow, PickList, RESULT_TONE, STATUS_TONE, fmtD, dateOnly, errText, exportRows, useQualityLookups,
  woLabel, woSub, projectLabel, empLabel,
} from '../components/qualityKit';

const resultOf = r => (r.overall_result === 'in_progress' && r.status === 'pending' ? 'scheduled' : r.overall_result);
const RUN_TONE = { ...RESULT_TONE, scheduled: 'muted' };

export default function FATManagement({ embedded = false, stage: fixedStage, projectId: fixedProject, urlParams, pageParams, setPage }) {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const initialProject = fixedProject || pageParams?.project || urlParams?.project || '';
  const [stage, setStage] = useState(() => fixedStage || (new URLSearchParams(window.location.search).get('tab') === 'sat' ? 'SAT' : 'FAT'));
  const [projectId, setProjectId] = useState(initialProject);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [edit, setEdit] = useState(null);
  const [lookups] = useQualityLookups();

  useEffect(() => { if (fixedProject) setProjectId(fixedProject); }, [fixedProject]);
  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/quality/test-runs', { params: { stage, project_id: projectId || undefined } }); setRows(r.data?.data || []); }
    catch (e) { toast.error(errText(e, 'Could not load test runs')); }
    finally { setLoading(false); }
  }, [stage, projectId, toast]);
  useEffect(() => { load(); }, [load]);

  const f = useListFilters(rows, {
    search: r => [r.run_number, r.title, r.product_name, r.serial_number, r.production_order_no, r.project_name, r.customer_witness, r.site_location],
    selects: [
      { key: 'result', label: 'Result', plural: 'results', get: resultOf },
      { key: 'project', label: 'Project', plural: 'projects', get: r => r.project_name },
      { key: 'punch', label: 'Punch points', plural: 'punch states', get: r => (r.punch_open > 0 ? 'open' : 'none open'), options: [{ value: 'open', label: 'Has open punch points' }, { value: 'none open', label: 'No open punch points' }] },
    ],
    date: r => r.customer_witness_date || r.created_at,
  });
  const count = v => rows.filter(r => resultOf(r) === v).length;
  const project = lookups.projects.find(p => String(p.id) === String(projectId));

  const create = async () => {
    if (!String(edit.title || '').trim()) return toast.error('Give the run a title');
    try {
      const body = Object.fromEntries(Object.entries({ ...edit, test_stage: stage }).map(([k, v]) => [k, v === '' ? null : v]));
      const r = await api.post('/quality/test-runs', body);
      toast.success(`${stage} run created`); setEdit(null); load(); if (r.data?.data?.id) setOpenId(r.data.data.id);
    } catch (e) { toast.error(errText(e, 'Could not create')); }
  };

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={ClipboardCheck} eyebrow="Quality" title="FAT / SAT" subtitle="Factory and site acceptance tests — readings, punch points, customer acceptance"
        actions={!readOnly ? <button className="plh-cta" onClick={() => setEdit({ title: '', production_order_id: '', project_id: projectId || '', customer_witness: '', customer_witness_date: '', site_location: '', serial_number: '', notes: '' })}><Plus size={14} /> New {stage} run</button> : null} />
    )}>
      {!fixedStage && <Tabs value={stage} onChange={setStage} tabs={[{ id: 'FAT', label: 'Factory acceptance (FAT)' }, { id: 'SAT', label: 'Site acceptance (SAT)' }]} />}
      <StatBand cols={4}>
        <Stat index={0} icon={Hourglass} tone="info" label="Scheduled / running" value={count('scheduled') + count('in_progress') + count('hold')} />
        <Stat index={1} icon={CheckCircle2} tone="success" label="Passed" value={count('pass')} sub={stage === 'SAT' ? `${rows.filter(r => r.customer_accepted).length} customer-accepted` : null} />
        <Stat index={2} icon={XCircle} tone="danger" label="Failed" value={count('fail')} />
        <Stat index={3} icon={ListChecks} tone="warning" label="Open punch points" value={rows.reduce((a, r) => a + Number(r.punch_open || 0), 0)} sub="block dispatch when Settings say so" />
      </StatBand>
      <div style={S.bar}>
        {!fixedProject && (
          <div style={{ width: 300 }}>
            <PickList options={lookups.projects} value={projectId} onChange={id => setProjectId(id ?? '')} getLabel={projectLabel} getSub={p => p.customer_name} placeholder="All projects" />
          </div>
        )}
        {fixedProject && project && <span style={S.muted}>Project: <b>{projectLabel(project)}</b></span>}
        <div style={{ flex: 1 }}><ListFilters f={f} placeholder="Search run, product, serial, order…" /></div>
        <button className="pulse-btn-secondary" disabled={!f.rows.length} onClick={() => exportRows(`${stage.toLowerCase()}_runs.csv`, [
          ['Run', 'run_number'], ['Title', 'title'], ['Product', 'product_name'], ['Serial', 'serial_number'], ['Production order', 'production_order_no'],
          ['Project', 'project_name'], ['Witness', 'customer_witness'], ['Witness date', r => dateOnly(r.customer_witness_date)], ['Site', 'site_location'],
          ['Result', resultOf], ['Customer accepted', r => (r.customer_accepted ? 'yes' : 'no')], ['Open punch points', 'punch_open'], ['Readings', 'measurement_count'],
        ], f.rows)}><Download size={13} /> CSV</button>
        {embedded && !readOnly && <button className="pulse-btn-primary" onClick={() => setEdit({ title: '', production_order_id: '', project_id: projectId || '', customer_witness: '', customer_witness_date: '', site_location: '', serial_number: '', notes: '' })}><Plus size={13} /> New {stage} run</button>}
      </div>
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Run', 'Title', 'Product / serial', 'Order / project', stage === 'SAT' ? 'Site' : 'Witness', 'Date', 'Punch', 'Result', stage === 'SAT' ? 'Customer' : 'Readings'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
          <tbody>
            {(loading || !f.rows.length) && <EmptyRow cols={9} loading={loading} any={rows.length > 0} none={`No ${stage} runs${project ? ' for this project' : ''} yet.`} />}
            {!loading && f.rows.map(r => (
              <tr key={r.id} {...rowOpen(() => setOpenId(r.id))}>
                <td style={{ ...S.td, fontWeight: 600, color: '#6B3FDB', whiteSpace: 'nowrap' }}>{r.run_number}</td>
                <td style={S.td}>{r.title || '—'}</td>
                <td style={S.td}>{r.product_name || '—'}{r.serial_number ? <div style={S.muted}>S/N {r.serial_number}</div> : null}</td>
                <td style={S.td}>{[r.production_order_no, r.project_name].filter(Boolean).join(' · ') || '—'}</td>
                <td style={S.td}>{(stage === 'SAT' ? r.site_location : r.customer_witness) || '—'}</td>
                <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(r.customer_witness_date || r.completed_at || r.created_at)}</td>
                <td style={S.td}>{r.punch_total ? `${r.punch_open} open / ${r.punch_total}` : '—'}</td>
                <td style={S.td}><Chip value={resultOf(r)} map={RUN_TONE} /></td>
                <td style={S.td}>{stage === 'SAT' ? (r.customer_accepted ? <Chip value="accepted" tone="good" /> : '—') : r.measurement_count || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {openId && <RunDialog id={openId} readOnly={readOnly} lookups={lookups} setPage={setPage} onClose={() => setOpenId(null)} onChanged={load} />}
      {edit && (
        <RecordDialog width={740} title={`New ${stage} run`} onClose={() => setEdit(null)} fields={[]}
          actions={<><button className="pulse-btn-secondary" onClick={() => setEdit(null)}>Cancel</button><button className="pulse-btn-primary" onClick={create}>Create</button></>}>
          <RunFields form={edit} set={(k, v) => setEdit(p => ({ ...p, [k]: v }))} lookups={lookups} stage={stage} lockProject={!!fixedProject} />
        </RecordDialog>
      )}
    </PageShell>
  );
}

function RunFields({ form, set, lookups, stage, lockProject, disabled }) {
  return (
    <>
      <Field label="Title *"><input style={S.inp} disabled={disabled} value={form.title || ''} onChange={e => set('title', e.target.value)} /></Field>
      <div style={S.grid3}>
        <Field label="Production order"><PickList disabled={disabled} options={lookups.production_orders} value={form.production_order_id ?? ''} onChange={(id, wo) => { set('production_order_id', id ?? ''); if (wo?.project_id && !form.project_id) set('project_id', wo.project_id); }} getLabel={woLabel} getSub={woSub} /></Field>
        <Field label="Project"><PickList disabled={disabled || lockProject} options={lookups.projects} value={form.project_id ?? ''} onChange={id => set('project_id', id ?? '')} getLabel={projectLabel} getSub={p => p.customer_name} /></Field>
        <Field label="Serial number"><input style={S.inp} disabled={disabled} value={form.serial_number || ''} onChange={e => set('serial_number', e.target.value)} /></Field>
        <Field label="Customer witness"><input style={S.inp} disabled={disabled} value={form.customer_witness || ''} onChange={e => set('customer_witness', e.target.value)} /></Field>
        <Field label={stage === 'SAT' ? 'Test date' : 'Witness date'}><input type="date" style={S.inp} disabled={disabled} value={dateOnly(form.customer_witness_date)} onChange={e => set('customer_witness_date', e.target.value)} /></Field>
        <Field label={stage === 'SAT' ? 'Site' : 'Test bay / location'}><input style={S.inp} disabled={disabled} value={form.site_location || ''} onChange={e => set('site_location', e.target.value)} /></Field>
      </div>
      <Field label="Notes"><textarea rows={2} style={S.inp} disabled={disabled} value={form.notes || ''} onChange={e => set('notes', e.target.value)} /></Field>
    </>
  );
}

function RunDialog({ id, readOnly, lookups, setPage, onClose, onChanged }) {
  const toast = useToast();
  const [run, setRun] = useState(null);
  const [head, setHead] = useState(null);
  const [newM, setNewM] = useState([]);
  const [punch, setPunch] = useState(null);
  const load = useCallback(async () => {
    try { const r = await api.get(`/quality/test-runs/${id}`); setRun(r.data?.data); setHead(null); setNewM([]); }
    catch (e) { toast.error(errText(e, 'Could not open the run')); onClose(); }
  }, [id, toast, onClose]);
  useEffect(() => { load(); }, [load]);
  const put = async (body, msg) => { try { await api.put(`/quality/test-runs/${id}`, body); toast.success(msg); await load(); onChanged(); } catch (e) { toast.error(errText(e, 'Could not save')); } };
  const act = async (fn, msg) => { try { await fn(); toast.success(msg); await load(); onChanged(); } catch (e) { toast.error(errText(e, 'Could not save')); } };
  if (!run) return null;
  const decided = run.overall_result === 'pass' || run.overall_result === 'fail';
  const can = !readOnly;
  const readings = () => {
    for (const m of newM) if (!m.parameter.trim() || m.actual === '' || Number.isNaN(Number(m.actual))) { toast.error('Each new reading needs a parameter and a numeric value'); return null; }
    return newM.map(m => ({ ...m, actual: Number(m.actual) }));
  };
  const result = (r) => {
    const ms = readings(); if (ms === null) return;
    if (r === 'passed' && run.punch_open > 0 && !window.confirm(`${run.punch_open} punch point(s) are still open. Pass anyway?`)) return;
    put({ result: r, status: r === 'hold' ? 'in-progress' : r, ...(ms.length ? { measurements: ms } : {}) }, r === 'passed' ? 'Run passed' : r === 'failed' ? 'Run failed' : 'Saved');
  };

  return (
    <RecordDialog width={900} title={`${run.run_number} — ${run.title || run.test_stage}`} subtitle={[run.test_stage, run.product_name, run.production_order_no, run.project_name].filter(Boolean).join(' · ')}
      badge={resultOf(run)} onClose={onClose}
      fields={head ? [] : [['Serial', run.serial_number || '—'], ['Witness', run.customer_witness || '—'], ['Date', fmtD(run.customer_witness_date)], ['Site / location', run.site_location || '—'],
        ['Customer accepted', run.customer_accepted ? `Yes (${fmtD(run.customer_accepted_at)})` : 'No'], ['Completed', fmtD(run.completed_at)], ['Notes', run.notes || '—']]}
      actions={can ? (
        <>
          {head ? <>
            <button className="pulse-btn-secondary" onClick={() => setHead(null)}>Cancel edit</button>
            <button className="pulse-btn-primary" onClick={() => put(Object.fromEntries(['title', 'notes', 'customer_witness', 'customer_witness_date', 'site_location', 'project_id', 'production_order_id', 'serial_number'].map(k => [k, head[k] === '' ? null : head[k]])), 'Run updated')}>Save details</button>
          </> : <>
            <button className="pulse-btn-secondary" onClick={() => setHead({ ...run, customer_witness_date: dateOnly(run.customer_witness_date) })}>Edit details</button>
            {!run.customer_accepted && <button className="pulse-btn-secondary" onClick={() => put({ customer_accepted: true, customer_accepted_at: new Date().toISOString().slice(0, 10) }, 'Customer acceptance recorded')}>Customer accepted</button>}
            {run.customer_accepted && <button className="pulse-btn-secondary" onClick={() => put({ customer_accepted: false, customer_accepted_at: null }, 'Acceptance withdrawn')}>Withdraw acceptance</button>}
            {run.overall_result !== 'fail' && <button className="pulse-btn-secondary" style={{ borderColor: '#dc2626', color: '#b91c1c' }} onClick={() => result('failed')}>Fail</button>}
            {!decided && <button className="pulse-btn-secondary" onClick={() => result('in-progress')}>Save readings</button>}
            {run.overall_result !== 'pass' && <button className="pulse-btn-primary" onClick={() => result('passed')}>Pass</button>}
            {decided && <button className="pulse-btn-secondary" onClick={() => result('in-progress')}>Reopen</button>}
          </>}
        </>
      ) : null}>
      {head && <RunFields form={head} set={(k, v) => setHead(p => ({ ...p, [k]: v }))} lookups={lookups} stage={run.test_stage} />}

      <SectionTitle>Readings</SectionTitle>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr>{['Parameter', 'Target', 'Measured', 'Unit', 'Result', 'When'].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
        <tbody>
          {!(run.measurements || []).length && !newM.length && <EmptyRow cols={6} none="No readings recorded." />}
          {(run.measurements || []).map(m => (
            <tr key={m.id}><td style={S.td}>{m.parameter_name}</td><td style={S.td}>{m.target_value ?? (m.notes || '—')}</td><td style={S.td}>{m.measured_value}</td>
              <td style={S.td}>{m.unit || '—'}</td><td style={S.td}><Chip value={m.result} map={RESULT_TONE} /></td><td style={S.td}>{fmtD(m.measurement_ts)}</td></tr>
          ))}
          {newM.map((m, i) => {
            const set = (k, v) => setNewM(p => p.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
            return (
              <tr key={`n${i}`}>
                <td style={S.td}><input style={S.inp} value={m.parameter} placeholder="Parameter" onChange={e => set('parameter', e.target.value)} /></td>
                <td style={S.td}><input style={S.inp} value={m.specified} placeholder="Target / spec" onChange={e => set('specified', e.target.value)} /></td>
                <td style={S.td}><input type="number" step="any" style={S.inp} value={m.actual} onChange={e => set('actual', e.target.value)} /></td>
                <td style={S.td}><input style={S.inp} value={m.unit} onChange={e => set('unit', e.target.value)} /></td>
                <td style={S.td}><select style={S.inp} value={m.result} onChange={e => set('result', e.target.value)}><option value="pass">Pass</option><option value="fail">Fail</option></select></td>
                <td style={S.td}><button className="pulse-btn-secondary" style={{ padding: '2px 8px' }} onClick={() => setNewM(p => p.filter((_, j) => j !== i))}>Remove</button></td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {can && <button className="pulse-btn-secondary" style={{ marginTop: 8 }} onClick={() => setNewM(p => [...p, { parameter: '', specified: '', actual: '', unit: '', result: 'pass' }])}><Plus size={12} /> Add reading</button>}
      {newM.length > 0 && <span style={{ ...S.muted, marginLeft: 10 }}>New readings are saved with Save readings / Pass / Fail. Saved readings are never overwritten.</span>}

      <SectionTitle>Punch points</SectionTitle>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr>{['Punch point', 'Severity', 'Owner', 'Due', 'Status', ''].map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
        <tbody>
          {!(run.punch_points || []).length && <EmptyRow cols={6} none="No punch points." />}
          {(run.punch_points || []).map(p => (
            <tr key={p.id}>
              <td style={S.td}>{p.description}{p.remarks ? <div style={S.muted}>{p.remarks}</div> : null}</td>
              <td style={S.td}><Chip value={p.severity} map={{ critical: 'bad', major: 'warn', minor: 'info' }} /></td>
              <td style={S.td}>{p.assigned_name || p.assigned_to || '—'}</td>
              <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtD(p.due_date)}</td>
              <td style={S.td}><Chip value={p.status} map={STATUS_TONE} /></td>
              <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{can && (['open', 'in_progress'].includes(p.status) ? <>
                <button className="pulse-btn-secondary" style={{ padding: '2px 8px' }} onClick={() => act(() => api.put(`/quality/punch-points/${p.id}`, { status: 'closed' }), 'Closed')}>Close</button>{' '}
                <button className="pulse-btn-secondary" style={{ padding: '2px 8px' }} onClick={() => { const why = window.prompt('Why is this punch point waived?'); if (why) act(() => api.put(`/quality/punch-points/${p.id}`, { status: 'waived', remarks: why }), 'Waived'); }}>Waive</button>
              </> : <button className="pulse-btn-secondary" style={{ padding: '2px 8px' }} onClick={() => act(() => api.put(`/quality/punch-points/${p.id}`, { status: 'open' }), 'Reopened')}>Reopen</button>)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {can && !punch && <button className="pulse-btn-secondary" style={{ marginTop: 8 }} onClick={() => setPunch({ description: '', severity: 'minor', assigned_to_id: '', due_date: '' })}><Plus size={12} /> Add punch point</button>}
      {punch && (
        <div style={{ border: '1px solid #ececf3', borderRadius: 10, padding: 12, marginTop: 10 }}>
          <div style={S.grid3}>
            <Field label="Punch point *" span={3}><input style={S.inp} value={punch.description} onChange={e => setPunch(p => ({ ...p, description: e.target.value }))} /></Field>
            <Field label="Severity"><select style={S.inp} value={punch.severity} onChange={e => setPunch(p => ({ ...p, severity: e.target.value }))}><option value="minor">Minor</option><option value="major">Major</option><option value="critical">Critical</option></select></Field>
            <Field label="Owner"><PickList options={lookups.employees} value={punch.assigned_to_id} onChange={id => setPunch(p => ({ ...p, assigned_to_id: id ?? '' }))} getLabel={empLabel} /></Field>
            <Field label="Due"><input type="date" style={S.inp} value={punch.due_date} onChange={e => setPunch(p => ({ ...p, due_date: e.target.value }))} /></Field>
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 }}>
            <button className="pulse-btn-secondary" onClick={() => setPunch(null)}>Cancel</button>
            <button className="pulse-btn-primary" onClick={() => {
              if (!punch.description.trim()) return toast.error('Describe the punch point');
              act(async () => { await api.post('/quality/punch-points', { test_run_id: run.id, ...Object.fromEntries(Object.entries(punch).map(([k, v]) => [k, v === '' ? null : v])) }); setPunch(null); }, 'Punch point added');
            }}>Add</button>
          </div>
        </div>
      )}
      {run.ncr_id && <p style={{ ...S.muted, marginTop: 10 }}>Linked NCR: <button className="pulse-btn-secondary" style={{ padding: '2px 8px' }} onClick={() => setPage?.('NCRManagement', { ncr: run.ncr_id })}>Open NCR</button></p>}
    </RecordDialog>
  );
}
