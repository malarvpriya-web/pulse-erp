// frontend/src/features/projects/pages/ResourceManagement.jsx
import React, { useState, useEffect, useCallback } from 'react';
import { Users, FolderKanban } from 'lucide-react';
import api from '@/services/api/client';
import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from 'recharts';
import { useToast } from '@/context/ToastContext';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { PageHero, PageShell } from '@/components/pulse-ui';

function EmptyState({ icon: Icon, title, sub, action }) {
  return (
    <div style={{
      display: 'flex', flexDirection: 'column', alignItems: 'center',
      padding: '48px 24px', textAlign: 'center', gap: 8,
      background: 'var(--color-background-secondary)',
      borderRadius: 'var(--border-radius-lg)',
      border: '0.5px solid var(--color-border-tertiary)',
    }}>
      {Icon && <Icon size={36} style={{ color: 'var(--color-text-secondary)', marginBottom: 4 }} />}
      <p style={{ fontSize: 15, fontWeight: 500, color: 'var(--color-text-primary)', margin: 0 }}>{title}</p>
      {sub && <p style={{ fontSize: 13, color: 'var(--color-text-secondary)', margin: 0 }}>{sub}</p>}
      {action}
    </div>
  );
}

const cardStyle = { background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, overflow: 'hidden', marginBottom: 16 };
const thStyle = { padding: '10px 16px', textAlign: 'left', fontWeight: 600, fontSize: 12, color: '#6b7280', background: '#fafafa', borderBottom: '1px solid #f0f0f4', whiteSpace: 'nowrap' };
const tdStyle = { padding: '10px 16px', fontSize: 13, color: '#111827', borderBottom: '1px solid #f8f8fc' };

const ALLOC_COLOR = (pct, target = 80) => {
  if (pct > 100) return '#dc2626';
  if (pct >= target) return '#6B3FDB';
  if (pct >= 50) return '#a78bfa';
  if (pct > 0) return '#ddd6fe';
  return '#f5f3ff';
};


export default function ResourceManagement({ setPage } = {}) {
  const toast = useToast();
  const [utilizationTarget, setUtilizationTarget] = useState(80);
  const [capacity, setCapacity] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [showAssign, setShowAssign] = useState(false);
  const [overAlloc, setOverAlloc] = useState(null);   // 409 OVER_ALLOCATED message awaiting confirm
  // project_id used to be a typed number defaulting to 1 (a test project) and
  // a failed assign closed the form silently. This form is how people get onto
  // a project — and so how their timesheet starts filling itself (11-25).
  const [assignForm, setAssignForm] = useState({ project_id: '', employee_id: '', role: '', allocation_pct: 100, start_date: '', end_date: '', billing_rate: 0 });
  const [activeProjects, setActiveProjects] = useState([]);

  useEffect(() => {
    api.get('/projects/employees').then(r => setEmployees(r.data || [])).catch(() => {});
    api.get('/projects/projects', { params: { status: 'active' } })
      .then(r => { const raw = r.data?.projects ?? r.data; setActiveProjects(Array.isArray(raw) ? raw : []); })
      .catch(() => setActiveProjects([]));
    api.get('/settings/projects')
      .then(r => { if (r.data?.utilization_target_pct) setUtilizationTarget(Number(r.data.utilization_target_pct)); })
      .catch(() => {});
  }, []);

  // Milestones and risks used to have their own tabs here, hard-wired to
  // project 1 (a deleted test project), duplicating Project Detail's
  // Milestones / Risks tabs. Removed 14 Dec 26 — one place for each.
  const load = useCallback(async () => {
    try {
      const r = await api.get('/projects/capacity/overview');
      setCapacity(r.data || []);
    } catch { setCapacity([]); }
  }, []);

  useEffect(() => { load(); }, [load]);

  const addResource = async (allowOver = false) => {
    if (!assignForm.project_id || !assignForm.employee_id) { toast.error('Choose a project and an employee'); return; }
    const pct = Number(assignForm.allocation_pct);
    if (!(pct > 0 && pct <= 100)) { toast.error('Allocation must be between 1 and 100 %'); return; }
    try {
      await api.post(`/projects/projects/${assignForm.project_id}/resources`, {
        ...assignForm, allocation_pct: pct, ...(allowOver ? { allow_over_allocation: true } : {}),
      });
      toast.success('Added to the project team — their timesheet now fills itself from attendance');
      setShowAssign(false); setOverAlloc(null); load();
    } catch (e) {
      // Project Settings → "warn on over-allocation": the server refuses above
      // 100 % unless the user confirms.
      if (e.response?.status === 409 && e.response?.data?.code === 'OVER_ALLOCATED') {
        setOverAlloc(e.response.data.error || 'This would allocate the employee over 100 %.');
        return;
      }
      toast.error(e.response?.data?.error || 'Could not assign');
    }
  };

  // One entry per week. Keyed on the full week-start date — slicing to 'YYYY-MM'
  // collapsed 8 columns into ~3 duplicate keys and mislabelled every column.
  const weeks = Array.from({ length: 8 }, (_, i) => {
    const d = new Date(); d.setDate(d.getDate() + (i - 2) * 7);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return { key: iso, label: d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) };
  });

  return (
    <PageShell dock={
      <PageHero
        icon={FolderKanban}
        eyebrow="Projects"
        title="Resource Management"
        subtitle={`Who is on which project, and how loaded they are · utilisation target ${utilizationTarget}%`}
      />
    }>
      <ConfirmDialog
        open={!!overAlloc}
        title="Over-allocate this person?"
        message={overAlloc ? `${overAlloc} Assign anyway?` : ''}
        confirmLabel="Assign anyway"
        variant="danger"
        onConfirm={() => addResource(true)}
        onCancel={() => setOverAlloc(null)}
      />

      <div style={{ fontSize: 12.5, color: '#6b7280', marginBottom: 16 }}>
        Milestones and risks are kept on each project:{' '}
        <button onClick={() => setPage?.('Projects')} style={{ background: 'none', border: 'none', padding: 0, color: 'var(--color-primary)', cursor: 'pointer', fontSize: 12.5, fontWeight: 600 }}>
          open a project → Milestones / Risks
        </button>.
      </div>

      {(
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
            <div style={{ display: 'flex', gap: 16, fontSize: 13 }}>
              {[['Over-allocated', '#dc2626', (capacity ?? []).filter(c => c.status === 'over').length], ['Fully booked', '#6B3FDB', (capacity ?? []).filter(c => c.status === 'full').length], ['Partial', '#a78bfa', (capacity ?? []).filter(c => c.status === 'partial').length], ['Available', '#059669', (capacity ?? []).filter(c => c.status === 'available').length]].map(([l, c, n]) => (
                <div key={l} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <div style={{ width: 12, height: 12, borderRadius: 2, background: c }} />
                  <span style={{ color: '#6b7280' }}>{l}: <strong style={{ color: c }}>{n}</strong></span>
                </div>
              ))}
            </div>
            <button onClick={() => setShowAssign(true)} style={{ padding: '8px 16px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>
              + Assign Resource
            </button>
          </div>

          {showAssign && (
            <div style={{ ...cardStyle, padding: 20, marginBottom: 16 }}>
              <h3 style={{ margin: '0 0 16px', fontSize: 15 }}>Assign Resource to Project</h3>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12 }}>
                <div>
                  <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Project</label>
                  <select value={assignForm.project_id} onChange={e => setAssignForm(p => ({ ...p, project_id: e.target.value }))}
                    style={{ width: '100%', padding: '8px 12px', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' }}>
                    <option value="">— select an active project —</option>
                    {activeProjects.map(p => (
                      <option key={p.id} value={p.id}>{p.project_code ? `${p.project_code} · ` : ''}{p.project_name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Employee</label>
                  <select value={assignForm.employee_id} onChange={e => setAssignForm(p => ({ ...p, employee_id: e.target.value }))}
                    style={{ width: '100%', padding: '8px 12px', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' }}>
                    <option value="">— select —</option>
                    {(employees ?? []).map(emp => (
                      <option key={emp.id} value={emp.id}>
                        {emp.first_name} {emp.last_name}{emp.designation ? ` · ${emp.designation}` : ''}
                      </option>
                    ))}
                  </select>
                </div>
                {[{ label: 'Role', key: 'role', type: 'text' }, { label: 'Allocation %', key: 'allocation_pct', type: 'number' }, { label: 'Start Date', key: 'start_date', type: 'date' }, { label: 'End Date', key: 'end_date', type: 'date' }, { label: 'Billing Rate (/hr)', key: 'billing_rate', type: 'number' }].map(f => (
                  <div key={f.key}>
                    <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>{f.label}</label>
                    <input type={f.type} value={assignForm[f.key]} onChange={e => setAssignForm(p => ({ ...p, [f.key]: e.target.value }))}
                      style={{ width: '100%', padding: '8px 12px', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' }} />
                  </div>
                ))}
              </div>
              <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
                <button onClick={() => addResource()} style={{ padding: '8px 16px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13 }}>Assign</button>
                <button onClick={() => setShowAssign(false)} style={{ padding: '8px 16px', background: '#f5f3ff', color: '#6b7280', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13 }}>Cancel</button>
              </div>
            </div>
          )}

          {capacity.length === 0 ? (
            <EmptyState icon={Users} title="No resource data" sub="Resource allocation will appear here" />
          ) : null}
          <div style={{ ...cardStyle, overflowX: 'auto', display: capacity.length === 0 ? 'none' : undefined }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 800 }}>
              <thead>
                <tr>
                  <th style={{ ...thStyle, minWidth: 200 }}>Employee</th>
                  <th style={{ ...thStyle, minWidth: 100 }}>Total %</th>
                  {weeks.map(w => <th key={w.key} style={{ ...thStyle, textAlign: 'center', minWidth: 90 }}>{w.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {(capacity ?? []).map((emp, i) => (
                  <tr key={i} style={{ background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                    <td style={tdStyle}>
                      <div style={{ fontWeight: 600 }}>{emp?.employee_name ?? '—'}</div>
                      <div style={{ fontSize: 11, color: '#6b7280' }}>{emp?.designation ?? ''}{emp?.department ? ` · ${emp.department}` : ''}</div>
                    </td>
                    <td style={{ ...tdStyle, textAlign: 'center' }}>
                      <span style={{ padding: '3px 10px', borderRadius: 6, fontSize: 12, fontWeight: 700, background: `${ALLOC_COLOR(emp?.total_allocation ?? 0, utilizationTarget)}30`, color: ALLOC_COLOR(emp?.total_allocation ?? 0, utilizationTarget) }}>
                        {emp?.total_allocation ?? 0}%
                      </span>
                    </td>
                    {weeks.map(w => {
                      const allocForWeek = emp?.total_allocation ?? 0;
                      const bg = ALLOC_COLOR(allocForWeek, utilizationTarget);
                      const textColor = allocForWeek > 50 ? '#fff' : '#374151';
                      return (
                        <td key={w.key} style={{ ...tdStyle, textAlign: 'center', padding: 4 }}>
                          <div style={{ background: bg, color: textColor, borderRadius: 6, padding: '6px 4px', fontSize: 11, fontWeight: 500, cursor: 'pointer' }}
                            title={(emp?.projects ?? []).map(p => `${p?.project_name ?? ''}: ${p?.allocation_pct ?? 0}%`).join('\n')}>
                            {allocForWeek > 0 ? `${allocForWeek}%` : '-'}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

    </PageShell>
  );
}
