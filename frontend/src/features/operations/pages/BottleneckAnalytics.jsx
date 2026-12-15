/**
 * Bottlenecks — every open queue in the company that has a due date, and how
 * late it is (15 Dec 26, operations fix-all).
 *
 * One row per queue (POs past delivery, production behind plan, tickets past
 * SLA, goods waiting for inspection, PRs waiting approval, orders past
 * delivery, overdue tasks, field visits past date). Numbers come from
 * GET /operations/bottlenecks — open, late, average / oldest days late and a
 * severity. Click a queue to see the late items and jump to the page that
 * clears them.
 */
import { useState, useEffect, useMemo } from 'react';
import api from '@/services/api/client';
import { AlertTriangle, Clock, CheckCircle, BarChart3, ListChecks, ExternalLink } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell } from 'recharts';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen, LoadError } from '@/components/pulse-ui';
import ListFilters, { fmtDate, apiError } from '@/features/performance/components/ListFilters';

const SEV = {
  critical: { bg: 'var(--color-danger-bg, #fee2e2)', color: '#991b1b', bar: '#ef4444', label: 'Critical' },
  high:     { bg: '#ffedd5', color: '#9a3412', bar: '#f97316', label: 'High' },
  medium:   { bg: 'var(--color-warning-bg, #fef3c7)', color: '#92400e', bar: '#f59e0b', label: 'Medium' },
  low:      { bg: '#ede9fe', color: '#5b21b6', bar: '#8b5cf6', label: 'Low' },
  ok:       { bg: 'var(--color-success-bg, #d1fae5)', color: '#065f46', bar: '#10b981', label: 'On time' },
};
const SEV_ORDER = ['critical', 'high', 'medium', 'low', 'ok'];

const th = { padding: '10px 14px', textAlign: 'left', fontWeight: 600, color: '#374151', borderBottom: '1px solid #f0f0f4', fontSize: 12, whiteSpace: 'nowrap' };
const td = { padding: '10px 14px', color: '#374151', fontSize: 13, borderBottom: '1px solid #f6f6f9' };

export default function BottleneckAnalytics({ setPage }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [opts, setOpts] = useState({ queue_departments: [], processes: [] });
  const [department, setDepartment] = useState('');
  const [process, setProcess] = useState('');
  const [severity, setSeverity] = useState('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(null);      // the queue whose items are shown
  const [items, setItems] = useState(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    api.get('/operations/filter-options').then(r => setOpts(r.data || {})).catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true); setError(null);
    const params = {};
    if (department) params.department = department;
    if (process) params.process = process;
    api.get('/operations/bottlenecks', { params })
      .then(r => { if (!cancelled) setRows(Array.isArray(r.data) ? r.data : []); })
      .catch(e => { if (!cancelled) { setRows([]); setError(apiError(e, 'Could not load bottlenecks')); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [department, process, reload]);

  useEffect(() => {
    if (!open) { setItems(null); return; }
    let cancelled = false;
    setItems(null);
    api.get(`/operations/bottlenecks/${open.process}/items`)
      .then(r => { if (!cancelled) setItems(r.data?.rows || []); })
      .catch(e => { if (!cancelled) setItems({ error: apiError(e, 'Could not load the items') }); });
    return () => { cancelled = true; };
  }, [open]);

  const shown = useMemo(() => rows
    .filter(r => !severity || r.severity === severity)
    .filter(r => !q || `${r.title} ${r.affected_dept}`.toLowerCase().includes(q.toLowerCase())),
  [rows, severity, q]);

  const late = rows.reduce((s, r) => s + (Number(r.late) || 0), 0);
  const openTotal = rows.reduce((s, r) => s + (Number(r.open) || 0), 0);
  const critical = rows.filter(r => r.severity === 'critical').length;
  const worst = rows.filter(r => r.late > 0).sort((a, b) => b.max_days_late - a.max_days_late)[0];
  const chart = shown.filter(r => r.late > 0).map(r => ({ name: r.title, avg: Number(r.avg_days_late) || 0, sev: r.severity }));

  const clear = () => { setDepartment(''); setProcess(''); setSeverity(''); setQ(''); };

  return (
    <PageShell dock={
      <PageHero icon={BarChart3} eyebrow="Operations" title="Bottlenecks"
        subtitle="Open work past its due date, queue by queue — click a queue to see the late items" />
    }>
      <StatBand>
        <Stat label="Open items" value={loading ? '…' : openTotal} index={0} />
        <Stat label="Late items" value={loading ? '…' : late} tone={late ? 'danger' : 'success'} index={1} />
        <Stat label="Critical queues" value={loading ? '…' : critical} tone={critical ? 'danger' : 'success'} onClick={() => setSeverity('critical')} index={2} />
        <Stat label="Oldest late item" value={loading ? '…' : worst ? `${worst.max_days_late} d` : '—'} sub={worst?.title} index={3} />
      </StatBand>
      <div style={{ height: 14 }} />

      <ListFilters search={q} onSearch={setQ} placeholder="Search queue or department…" noun="queue"
        shown={shown.length} total={rows.length} onClear={clear}
        selects={[
          { key: 'department', label: 'Department', allLabel: 'All departments', value: department, onChange: setDepartment,
            options: (opts.queue_departments || []).map(d => ({ value: d, label: d })) },
          { key: 'process', label: 'Queue', allLabel: 'All queues', value: process, onChange: setProcess, width: 220,
            options: (opts.processes || []).map(p => ({ value: p.value, label: p.label })) },
          { key: 'severity', label: 'Severity', allLabel: 'Any severity', value: severity, onChange: setSeverity,
            options: SEV_ORDER.map(s => ({ value: s, label: SEV[s].label })) },
        ]} />

      {error && <LoadError message={error} onRetry={() => setReload(n => n + 1)} />}

      {chart.length > 0 && (
        <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', padding: 20, marginBottom: 16 }}>
          <h2 style={{ fontSize: 15, fontWeight: 600, color: '#1f2937', margin: '0 0 14px' }}>Average days late, by queue</h2>
          <ResponsiveContainer width="100%" height={Math.max(160, chart.length * 38)}>
            <BarChart data={chart} layout="vertical" margin={{ left: 10, right: 24 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f4" horizontal={false} />
              <XAxis type="number" tick={{ fontSize: 11 }} unit=" d" allowDecimals={false} />
              <YAxis type="category" dataKey="name" width={230} tick={{ fontSize: 11 }} />
              <Tooltip formatter={v => [`${v} days`, 'Average late']} />
              <Bar dataKey="avg" radius={[0, 4, 4, 0]} name="Average days late">
                {chart.map(c => <Cell key={c.name} fill={(SEV[c.sev] || SEV.low).bar} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}

      <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', overflow: 'auto' }}>
        {loading ? <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Loading…</div>
          : shown.length === 0 ? (
            <div style={{ padding: 40, textAlign: 'center', color: '#6b7280' }}>
              <CheckCircle size={30} color="#10b981" style={{ display: 'block', margin: '0 auto 8px' }} />
              {rows.length ? 'No queue matches these filters.' : 'Nothing is late — every open queue is within its due date.'}
            </div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr style={{ background: '#f9fafb' }}>
                {['Severity', 'Queue', 'Department', 'Open', 'Late', 'Avg days late', 'Oldest', ''].map(h => <th key={h} style={th}>{h}</th>)}
              </tr></thead>
              <tbody>
                {shown.map(r => {
                  const s = SEV[r.severity] || SEV.low;
                  return (
                    <tr key={r.id} {...rowOpen(() => setOpen(r))}>
                      <td style={td}><span style={{ background: s.bg, color: s.color, padding: '3px 10px', borderRadius: 20, fontSize: 11, fontWeight: 700 }}>{s.label}</span></td>
                      <td style={{ ...td, fontWeight: 600, color: '#1f2937' }}>{r.title}</td>
                      <td style={td}>{r.affected_dept}</td>
                      <td style={td}>{r.open}</td>
                      <td style={{ ...td, color: r.late ? '#b91c1c' : '#065f46', fontWeight: 600 }}>{r.late}</td>
                      <td style={td}>{r.late ? r.avg_days_late : '—'}</td>
                      <td style={td}>{r.late ? `${r.max_days_late} d` : '—'}</td>
                      <td style={{ ...td, color: 'var(--color-primary, #6B3FDB)', whiteSpace: 'nowrap' }}><ListChecks size={14} style={{ verticalAlign: -2 }} /> Items</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
      </div>
      <p style={{ fontSize: 12, color: '#9ca3af', margin: '10px 2px 0' }}>
        <Clock size={12} style={{ verticalAlign: -2 }} /> Severity: critical when half or more of a queue is late or the oldest is 30+ days late; ok when nothing is late.
        Inspection and approval allowances are set in Operations settings.
      </p>

      {open && (
        <RecordDialog title={open.title} subtitle={`${open.affected_dept} · ${open.late} late of ${open.open} open`} onClose={() => setOpen(null)} width={760}
          record={{}} fields={[]}
          actions={open.page && setPage ? (
            <button type="button" className="pulse-btn-primary" onClick={() => { setOpen(null); setPage(open.page); }}>
              <ExternalLink size={14} style={{ verticalAlign: -2 }} /> Open {open.affected_dept} page
            </button>
          ) : null}>
          {items == null ? <div style={{ padding: 20, color: '#9ca3af' }}>Loading…</div>
            : items.error ? <div style={{ padding: 20, color: '#b91c1c' }}><AlertTriangle size={14} /> {items.error}</div>
            : items.length === 0 ? <div style={{ padding: 20, color: '#6b7280' }}>No open items.</div>
            : (
              <div style={{ maxHeight: 420, overflow: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead><tr style={{ background: '#f9fafb', position: 'sticky', top: 0 }}>
                    {['Reference', 'For', 'Due', 'Status', 'Days late'].map(h => <th key={h} style={th}>{h}</th>)}
                  </tr></thead>
                  <tbody>
                    {items.map(it => (
                      <tr key={`${it.id}-${it.ref}`}>
                        <td style={{ ...td, fontWeight: 600 }}>{it.ref || `#${it.id}`}</td>
                        <td style={td}>{it.party || '—'}</td>
                        <td style={td}>{fmtDate(it.due)}</td>
                        <td style={td}>{it.status || '—'}</td>
                        <td style={{ ...td, color: it.days_late > 0 ? '#b91c1c' : '#065f46', fontWeight: 600 }}>{it.days_late > 0 ? it.days_late : 'On time'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
        </RecordDialog>
      )}
    </PageShell>
  );
}
