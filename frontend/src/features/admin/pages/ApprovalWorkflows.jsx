/**
 * Approval Workflows — the step-by-step approval chains Pulse actually runs
 * (15 Dec 26, operations fix-all; was Workflow Center → Configuration).
 *
 * Each workflow lists its steps in order: who approves (a role) and how long
 * they have (SLA hours). Admins can rename a workflow, switch it on or off and
 * edit each step's name, approver role and SLA. There is no "New workflow":
 * a workflow only runs when a module calls it (Projects on create, Travel on
 * submit), so a new one would do nothing. "Used by" says which module runs it.
 * Rule-based automation (when X happens, do Y) lives in Workflow Builder.
 */
import { useState, useEffect, useMemo } from 'react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { useAuth } from '@/context/AuthContext';
import { PageHero, PageShell, RecordDialog, rowOpen, LoadError } from '@/components/pulse-ui';
import ListFilters, { fmtDate, apiError } from '@/features/performance/components/ListFilters';
import { GitBranch, ToggleLeft, ToggleRight, Pencil, ArrowRight } from 'lucide-react';

const card = { background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4' };
const input = { width: '100%', padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' };
const th = { padding: '8px 12px', textAlign: 'left', fontWeight: 600, color: '#374151', borderBottom: '1px solid #f0f0f4', fontSize: 12 };
const td = { padding: '8px 12px', color: '#374151', fontSize: 13, borderBottom: '1px solid #f6f6f9' };

export default function ApprovalWorkflows({ setPage }) {
  const toast = useToast();
  const { hasAnyRole } = useAuth();
  const isSuper = hasAnyRole?.('super_admin');
  const [rows, setRows] = useState([]);
  const [roles, setRoles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [reload, setReload] = useState(0);
  const [q, setQ] = useState('');
  const [active, setActive] = useState('');
  const [module, setModule] = useState('');
  const [open, setOpen] = useState(null);       // workflow being edited
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true); setError(null);
    Promise.all([api.get('/operations/workflows'), api.get('/operations/workflow-roles')])
      .then(([w, r]) => { if (!cancelled) { setRows(Array.isArray(w.data) ? w.data : []); setRoles(Array.isArray(r.data) ? r.data : []); } })
      .catch(e => { if (!cancelled) setError(apiError(e, 'Could not load workflows')); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [reload]);

  const roleLabel = code => roles.find(r => r.code === code)?.label || code || '—';
  const shown = useMemo(() => rows
    .filter(w => !active || String(w.is_active) === active)
    .filter(w => !module || w.module === module)
    .filter(w => !q || `${w.name} ${w.description || ''} ${w.module}`.toLowerCase().includes(q.toLowerCase())), [rows, q, active, module]);

  const canEdit = w => w.company_id != null || isSuper;

  const toggle = async (w, e) => {
    e?.stopPropagation();
    if (!canEdit(w)) { toast.error('This workflow is shared by every company — only a super admin can change it.'); return; }
    try {
      await api.put(`/operations/workflows/${w.id}/toggle`, { is_active: !w.is_active });
      toast.success(`${w.name} ${w.is_active ? 'switched off' : 'switched on'}`);
      setReload(n => n + 1);
    } catch (err) { toast.error(apiError(err, 'Could not change the workflow')); }
  };

  const openEdit = w => {
    setOpen(w);
    setDraft({ name: w.name, description: w.description || '', steps: w.steps.map(s => ({ ...s })) });
  };

  const save = async () => {
    setSaving(true);
    try {
      if (draft.name !== open.name || draft.description !== (open.description || '')) {
        await api.put(`/operations/workflows/${open.id}`, { name: draft.name, description: draft.description });
      }
      for (const s of draft.steps) {
        const was = open.steps.find(x => x.id === s.id);
        if (!was || (was.step_name === s.step_name && was.assignee_role === s.assignee_role && String(was.sla_hours ?? '') === String(s.sla_hours ?? ''))) continue;
        await api.put(`/operations/workflows/${open.id}/steps/${s.id}`, {
          step_name: s.step_name, ...(s.is_terminal ? {} : { assignee_role: s.assignee_role, sla_hours: s.sla_hours === '' || s.sla_hours == null ? null : Number(s.sla_hours) }),
        });
      }
      toast.success('Workflow saved');
      setOpen(null); setReload(n => n + 1);
    } catch (err) { toast.error(apiError(err, 'Could not save the workflow')); }
    finally { setSaving(false); }
  };

  const setStep = (i, k, v) => setDraft(d => ({ ...d, steps: d.steps.map((s, j) => j === i ? { ...s, [k]: v } : s) }));

  return (
    <PageShell dock={
      <PageHero icon={GitBranch} eyebrow="Settings" title="Approval Workflows"
        subtitle="Who approves what, in which order, and how long each step may take"
        actions={setPage ? <>
          <button type="button" className="plh-cta plh-cta--ghost" onClick={() => setPage('ApproverSetup')}>Approver Setup <ArrowRight size={13} /></button>
          <button type="button" className="plh-cta plh-cta--ghost" onClick={() => setPage('WorkflowBuilder')}>Workflow Builder <ArrowRight size={13} /></button>
        </> : null} />
    }>
      <ListFilters search={q} onSearch={setQ} placeholder="Search workflow…" noun="workflow"
        shown={shown.length} total={rows.length} onClear={() => { setQ(''); setActive(''); setModule(''); }}
        selects={[
          { key: 'module', label: 'Module', allLabel: 'All modules', value: module, onChange: setModule,
            options: [...new Set(rows.map(r => r.module).filter(Boolean))].map(m => ({ value: m, label: m[0].toUpperCase() + m.slice(1) })) },
          { key: 'active', label: 'State', allLabel: 'On and off', value: active, onChange: setActive,
            options: [{ value: 'true', label: 'On' }, { value: 'false', label: 'Off' }] },
        ]} />

      {error && <LoadError message={error} onRetry={() => setReload(n => n + 1)} />}
      {loading ? <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Loading…</div>
        : shown.length === 0 ? <div style={{ ...card, padding: 40, textAlign: 'center', color: '#6b7280' }}>{rows.length ? 'No workflow matches these filters.' : 'No approval workflows.'}</div>
        : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {shown.map(w => (
              <div key={w.id} style={{ ...card, padding: '16px 20px' }} {...rowOpen(() => openEdit(w))}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 16 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                      <strong style={{ fontSize: 14, color: '#1f2937' }}>{w.name}</strong>
                      <span style={{ background: '#ede9fe', color: '#6B3FDB', padding: '2px 8px', borderRadius: 20, fontSize: 11, fontWeight: 600 }}>{w.module}</span>
                      {w.company_id == null && <span style={{ background: '#f3f4f6', color: '#374151', padding: '2px 8px', borderRadius: 20, fontSize: 11 }}>All companies</span>}
                    </div>
                    {w.description && <div style={{ fontSize: 12, color: '#6b7280' }}>{w.description}</div>}
                    <div style={{ fontSize: 12, color: '#6b7280', marginTop: 4 }}>
                      {w.used_by} · {w.runs} run{w.runs === 1 ? '' : 's'}{w.pending_runs ? `, ${w.pending_runs} waiting` : ''}{w.last_run_at ? ` · last ${fmtDate(w.last_run_at)}` : ''}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
                      {w.steps.map((s, i) => (
                        <span key={s.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          {i > 0 && <ArrowRight size={12} color="#9ca3af" />}
                          <span style={{ border: '1px solid #e5e7eb', borderRadius: 8, padding: '4px 8px', fontSize: 12 }}>
                            <strong>{s.step_name}</strong>{s.assignee_role ? <span style={{ color: '#6b7280' }}> · {roleLabel(s.assignee_role)}{s.sla_hours ? ` · ${s.sla_hours} h` : ''}</span> : null}
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                    <span style={{ fontSize: 12, color: '#6b7280', display: 'inline-flex', alignItems: 'center', gap: 4 }}><Pencil size={12} /> Edit</span>
                    <button type="button" aria-label={w.is_active ? `Switch off ${w.name}` : `Switch on ${w.name}`} onClick={e => toggle(w, e)}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', color: w.is_active ? '#6B3FDB' : '#9ca3af', padding: 0, display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                      {w.is_active ? <ToggleRight size={26} /> : <ToggleLeft size={26} />}{w.is_active ? 'On' : 'Off'}
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

      {open && draft && (
        <RecordDialog title={`Edit — ${open.name}`} subtitle={open.used_by} record={{}} fields={[]} width={760} onClose={() => setOpen(null)}
          actions={canEdit(open) ? <>
            <button type="button" className="pulse-btn-secondary" onClick={() => setOpen(null)}>Cancel</button>
            <button type="button" className="pulse-btn-primary" disabled={saving || !draft.name.trim()} onClick={save}>{saving ? 'Saving…' : 'Save'}</button>
          </> : <span style={{ fontSize: 12, color: '#6b7280' }}>Shared by every company — only a super admin can change it.</span>}>
          <fieldset disabled={!canEdit(open)} style={{ border: 'none', padding: 0, margin: 0 }}>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 10 }}>Name
              <input style={{ ...input, marginTop: 4 }} value={draft.name} onChange={e => setDraft(d => ({ ...d, name: e.target.value }))} />
            </label>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 14 }}>Description
              <input style={{ ...input, marginTop: 4 }} value={draft.description} onChange={e => setDraft(d => ({ ...d, description: e.target.value }))} />
            </label>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr style={{ background: '#f9fafb' }}>{['#', 'Step', 'Approver role', 'SLA (hours)'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
              <tbody>
                {draft.steps.map((s, i) => (
                  <tr key={s.id}>
                    <td style={td}>{s.sequence_order}</td>
                    <td style={td}><input style={input} value={s.step_name} onChange={e => setStep(i, 'step_name', e.target.value)} /></td>
                    <td style={td}>
                      <select style={input} disabled={s.is_terminal} value={s.assignee_role || ''} onChange={e => setStep(i, 'assignee_role', e.target.value)}>
                        <option value="">{s.is_terminal ? '— end step —' : 'Choose a role'}</option>
                        {roles.map(r => <option key={r.code} value={r.code}>{r.label}</option>)}
                      </select>
                    </td>
                    <td style={{ ...td, width: 110 }}><input type="number" min={1} max={720} disabled={s.is_terminal} style={input} value={s.sla_hours ?? ''} onChange={e => setStep(i, 'sla_hours', e.target.value)} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </fieldset>
        </RecordDialog>
      )}
    </PageShell>
  );
}
