/**
 * Department Workload — open work against capacity, per department
 * (15 Dec 26, operations fix-all).
 *
 * Staff counted are this company's active employees only (the old page counted
 * every company and showed empty departments as 100%). Open work = open tasks
 * + open service tickets assigned to the department's people. Capacity =
 * headcount × "tasks per person" (an admin setting on this page). A department
 * with nobody in it shows no utilisation rather than a made-up one. Click a
 * department to see who carries the work.
 */
import { useState, useEffect, useMemo } from 'react';
import api from '@/services/api/client';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell, ReferenceLine } from 'recharts';
import { Users, AlertTriangle, Network, Settings2 } from 'lucide-react';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen, LoadError } from '@/components/pulse-ui';
import ListFilters, { apiError } from '@/features/performance/components/ListFilters';
import { useAuth } from '@/context/AuthContext';

const barColor = pct => pct == null ? '#d1d5db' : pct >= 90 ? '#ef4444' : pct >= 70 ? '#f59e0b' : '#10b981';
const band = pct => pct == null ? 'none' : pct >= 90 ? 'over' : pct >= 70 ? 'high' : 'normal';
const BAND = {
  over:   { label: 'Overloaded', bg: '#fee2e2', color: '#991b1b' },
  high:   { label: 'High',       bg: '#fef3c7', color: '#92400e' },
  normal: { label: 'Normal',     bg: '#d1fae5', color: '#065f46' },
  none:   { label: 'No staff',   bg: '#f3f4f6', color: '#6b7280' },
};
const th = { padding: '10px 14px', textAlign: 'left', fontWeight: 600, color: '#374151', borderBottom: '1px solid #f0f0f4', fontSize: 12, whiteSpace: 'nowrap' };
const td = { padding: '10px 14px', color: '#374151', fontSize: 13, borderBottom: '1px solid #f6f6f9' };

export default function DepartmentWorkload() {
  const { hasAnyRole } = useAuth();
  const isAdmin = hasAnyRole?.('admin', 'super_admin');
  const [data, setData] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [reload, setReload] = useState(0);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState(null);
  const [people, setPeople] = useState(null);
  const [settings, setSettings] = useState(null);
  const [editSettings, setEditSettings] = useState(false);
  const [draft, setDraft] = useState({});
  const [saveMsg, setSaveMsg] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true); setError(null);
    Promise.all([api.get('/operations/department-workload'), api.get('/operations/settings')])
      .then(([w, s]) => { if (!cancelled) { setData(Array.isArray(w.data) ? w.data : []); setSettings(s.data); } })
      .catch(e => { if (!cancelled) { setData([]); setError(apiError(e, 'Could not load department workload')); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [reload]);

  useEffect(() => {
    if (!open) { setPeople(null); return; }
    let cancelled = false;
    api.get(`/operations/department-workload/${encodeURIComponent(open.department)}/people`)
      .then(r => { if (!cancelled) setPeople(Array.isArray(r.data) ? r.data : []); })
      .catch(e => { if (!cancelled) setPeople({ error: apiError(e, 'Could not load people') }); });
    return () => { cancelled = true; };
  }, [open]);

  const shown = useMemo(() => data
    .filter(d => !status || band(d.utilization_pct) === status)
    .filter(d => !q || String(d.department).toLowerCase().includes(q.toLowerCase())), [data, q, status]);

  const staff = data.reduce((s, d) => s + (Number(d.employee_count) || 0), 0);
  const work = data.reduce((s, d) => s + (Number(d.open_work) || 0), 0);
  const overdue = data.reduce((s, d) => s + (Number(d.overdue_tasks) || 0) + (Number(d.overdue_tickets) || 0), 0);
  const overloaded = data.filter(d => band(d.utilization_pct) === 'over').length;

  const saveSettings = async () => {
    setSaveMsg('');
    try {
      const r = await api.put('/operations/settings', {
        tasks_per_person: Number(draft.tasks_per_person),
        grn_inspection_days: Number(draft.grn_inspection_days),
        pr_approval_days: Number(draft.pr_approval_days),
      });
      setSettings(r.data?.settings || r.data);
      setEditSettings(false);
      setReload(n => n + 1);
    } catch (e) { setSaveMsg(apiError(e, 'Could not save')); }
  };

  return (
    <PageShell dock={
      <PageHero icon={Network} eyebrow="Operations" title="Department Workload"
        subtitle="Open tasks and tickets against each department's capacity — click a department to see its people"
        actions={isAdmin ? (
          <button type="button" className="plh-cta plh-cta--ghost" onClick={() => { setDraft(settings || {}); setSaveMsg(''); setEditSettings(true); }}>
            <Settings2 size={14} /> Capacity settings
          </button>
        ) : null} />
    }>
      <StatBand>
        <Stat label="Staff" value={loading ? '…' : staff} index={0} />
        <Stat label="Open work" value={loading ? '…' : work} sub="tasks + tickets" index={1} />
        <Stat label="Overdue" value={loading ? '…' : overdue} tone={overdue ? 'danger' : 'success'} index={2} />
        <Stat label="Overloaded departments" value={loading ? '…' : overloaded} tone={overloaded ? 'danger' : 'success'} onClick={() => setStatus('over')} index={3} />
      </StatBand>
      <div style={{ height: 14 }} />

      <ListFilters search={q} onSearch={setQ} placeholder="Search department…" noun="department"
        shown={shown.length} total={data.length} onClear={() => { setQ(''); setStatus(''); }}
        selects={[{ key: 'status', label: 'Load', allLabel: 'Any load', value: status, onChange: setStatus,
          options: Object.entries(BAND).map(([value, b]) => ({ value, label: b.label })) }]}>
        {settings && <span style={{ fontSize: 12, color: '#6b7280' }}>Capacity: {settings.tasks_per_person} open items per person</span>}
      </ListFilters>

      {error && <LoadError message={error} onRetry={() => setReload(n => n + 1)} />}

      {loading ? <div style={{ textAlign: 'center', padding: 40, color: '#9ca3af' }}>Loading…</div>
        : data.length === 0 && !error ? (
          <div style={{ background: '#fff', borderRadius: 12, padding: 60, textAlign: 'center', border: '1px solid #f0f0f4' }}>
            <Users size={40} color="#d1d5db" style={{ marginBottom: 12 }} />
            <p style={{ color: '#6b7280' }}>No active employees with a department yet.</p>
          </div>
        ) : (
          <>
            {overloaded > 0 && (
              <div style={{ background: '#fee2e2', border: '1px solid #fca5a5', borderRadius: 10, padding: '10px 14px', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 10 }}>
                <AlertTriangle size={16} color="#991b1b" />
                <span style={{ fontSize: 13, color: '#991b1b', fontWeight: 500 }}>{overloaded} department{overloaded === 1 ? ' is' : 's are'} over 90% of capacity</span>
              </div>
            )}
            {shown.some(d => d.utilization_pct != null) && (
              <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', padding: 20, marginBottom: 16 }}>
                <h2 style={{ fontSize: 15, fontWeight: 600, color: '#1f2937', margin: '0 0 14px' }}>Utilisation by department</h2>
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={shown.filter(d => d.utilization_pct != null)} margin={{ top: 0, right: 16, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f4" />
                    <XAxis dataKey="department" tick={{ fontSize: 11 }} />
                    <YAxis tickFormatter={v => `${v}%`} tick={{ fontSize: 11 }} domain={[0, max => Math.max(100, Math.ceil(max / 10) * 10)]} />
                    <Tooltip formatter={v => [`${v}%`, 'Utilisation']} />
                    <ReferenceLine y={100} stroke="#ef4444" strokeDasharray="4 4" />
                    <Bar dataKey="utilization_pct" radius={[4, 4, 0, 0]} name="Utilisation %">
                      {shown.filter(d => d.utilization_pct != null).map(d => <Cell key={d.department} fill={barColor(d.utilization_pct)} />)}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
            <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', overflow: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr style={{ background: '#f9fafb' }}>
                  {['Department', 'Staff', 'Open tasks', 'Open tickets', 'Overdue', 'Capacity', 'Utilisation', 'Load'].map(h => <th key={h} style={th}>{h}</th>)}
                </tr></thead>
                <tbody>
                  {shown.map(d => {
                    const pct = d.utilization_pct;
                    const b = BAND[band(pct)];
                    const od = (Number(d.overdue_tasks) || 0) + (Number(d.overdue_tickets) || 0);
                    return (
                      <tr key={d.department} {...rowOpen(() => setOpen(d))}>
                        <td style={{ ...td, fontWeight: 600, color: '#1f2937' }}>{d.department}</td>
                        <td style={td}>{d.employee_count}</td>
                        <td style={td}>{d.active_tasks}</td>
                        <td style={td}>{d.open_tickets}</td>
                        <td style={{ ...td, color: od ? '#b91c1c' : '#374151', fontWeight: od ? 600 : 400 }}>{od}</td>
                        <td style={td}>{d.capacity || '—'}</td>
                        <td style={td}>
                          {pct == null ? '—' : (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 140 }}>
                              <div style={{ flex: 1, background: '#f3f4f6', borderRadius: 4, height: 8 }}>
                                <div style={{ width: `${Math.min(100, pct)}%`, height: '100%', background: barColor(pct), borderRadius: 4 }} />
                              </div>
                              <span style={{ fontSize: 12, fontWeight: 600, color: barColor(pct), minWidth: 38 }}>{pct}%</span>
                            </div>
                          )}
                        </td>
                        <td style={td}><span style={{ background: b.bg, color: b.color, padding: '3px 10px', borderRadius: 20, fontSize: 11, fontWeight: 600 }}>{b.label}</span></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}

      {open && (
        <RecordDialog title={open.department} subtitle={`${open.employee_count} staff · ${open.open_work} open items · capacity ${open.capacity || '—'}`}
          record={{}} fields={[]} width={680} onClose={() => setOpen(null)}>
          {people == null ? <div style={{ color: '#9ca3af' }}>Loading…</div>
            : people.error ? <div style={{ color: '#b91c1c' }}>{people.error}</div>
            : people.length === 0 ? <div style={{ color: '#6b7280' }}>No active staff in this department.</div>
            : (
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr style={{ background: '#f9fafb' }}>
                  {['Person', 'Designation', 'Open tasks', 'Overdue tasks', 'Open tickets'].map(h => <th key={h} style={th}>{h}</th>)}
                </tr></thead>
                <tbody>
                  {people.map(p => (
                    <tr key={p.id}>
                      <td style={{ ...td, fontWeight: 600 }}>{p.name}</td>
                      <td style={td}>{p.designation || '—'}</td>
                      <td style={td}>{p.open_tasks}</td>
                      <td style={{ ...td, color: p.overdue_tasks ? '#b91c1c' : '#374151' }}>{p.overdue_tasks}</td>
                      <td style={td}>{p.open_tickets}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
        </RecordDialog>
      )}

      {editSettings && (
        <RecordDialog title="Operations settings" subtitle="Used by Department Workload and Bottlenecks" record={{}} fields={[]} width={480}
          onClose={() => setEditSettings(false)}
          actions={<>
            <button type="button" className="pulse-btn-secondary" onClick={() => setEditSettings(false)}>Cancel</button>
            <button type="button" className="pulse-btn-primary" onClick={saveSettings}>Save</button>
          </>}>
          {[
            ['tasks_per_person', 'Open items one person can carry', 1, 100],
            ['grn_inspection_days', 'Days allowed to inspect received goods', 0, 60],
            ['pr_approval_days', 'Days allowed to approve a purchase request', 0, 60],
          ].map(([k, label, min, max]) => (
            <label key={k} style={{ display: 'block', marginBottom: 12, fontSize: 13, color: '#374151' }}>
              {label}
              <input type="number" min={min} max={max} value={draft[k] ?? ''} onChange={e => setDraft(d => ({ ...d, [k]: e.target.value }))}
                style={{ display: 'block', width: '100%', marginTop: 4, padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, boxSizing: 'border-box' }} />
            </label>
          ))}
          {saveMsg && <div style={{ color: '#b91c1c', fontSize: 13 }}>{saveMsg}</div>}
        </RecordDialog>
      )}
    </PageShell>
  );
}
