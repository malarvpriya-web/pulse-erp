// frontend/src/features/production/pages/WorkCentrePlanning.jsx
//
// Work Centres — the one place work centres are added, edited and retired
// (the CRP workbench used to carry a second capacity editor). Shows each
// centre's weekly capacity vs the remaining hours of open operations, a daily
// load chart over a date range, and the open orders behind the load.
//
// Capacity everywhere = hours/day × efficiency × machines (× working days for
// a week) — the same formula the dashboard, CRP and this page's API use.
import { useState, useEffect, useCallback, useMemo } from 'react';
import { Factory } from 'lucide-react';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer, ReferenceLine } from 'recharts';
import api from '@/services/api/client';
import { fmtDate } from '@/utils/dateFormatter';
import { PageHero, PageShell } from '@/components/pulse-ui';
import { Dialog } from '../components/OrderExtras';

const CHART_COLORS = ['#6B3FDB', '#2563eb', '#6d28d9', '#16a34a', '#dc2626', '#0891b2', '#ca8a04', '#db2777'];
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const lbl = { fontSize: 12, fontWeight: 600, color: '#374151', display: 'block', marginBottom: 4 };
const inp = { width: '100%', padding: '8px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' };
const th = { padding: '9px 12px', textAlign: 'left', borderBottom: '1px solid #e9e4ff', color: '#4c1d95', fontWeight: 600, fontSize: 12, whiteSpace: 'nowrap' };
const td = { padding: '9px 12px', fontSize: 13, color: '#374151', borderBottom: '1px solid #f0ebff', whiteSpace: 'nowrap' };

const EMPTY_WC = { name: '', department: '', capacity_hours_per_day: '', efficiency_pct: 100, working_days_per_week: 6, num_machines: 1, cost_per_hour: 0, labour_rate_per_hour: 0, num_operators: 0 };
const WC_FIELDS = [
  ['capacity_hours_per_day', 'Hours per day', '0–24'],
  ['efficiency_pct', 'Efficiency %', '1–200'],
  ['working_days_per_week', 'Working days / week', '1–7'],
  ['num_machines', 'Machines', 'parallel units'],
  ['cost_per_hour', 'Machine cost / hr (₹)', ''],
  ['labour_rate_per_hour', 'Labour rate / hr (₹)', ''],
  ['num_operators', 'Operators', ''],
];

function UtilizationBar({ pct }) {
  const color = pct > 100 ? '#dc2626' : pct >= 90 ? '#dc2626' : pct >= 70 ? '#6d28d9' : '#16a34a';
  return (
    <div style={{ width: '100%' }}>
      <div style={{ height: 8, background: '#e9e4ff', borderRadius: 4, overflow: 'hidden', marginBottom: 3 }}>
        <div style={{ height: '100%', width: `${Math.min(pct, 100)}%`, background: color, borderRadius: 4, transition: 'width 0.5s' }} />
      </div>
      <div style={{ fontSize: 11, fontWeight: 700, color }}>{pct}%{pct > 100 ? ' · over capacity' : ''}</div>
    </div>
  );
}

export default function WorkCentrePlanning() {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [workCentres, setWCs]       = useState([]);
  const [orders, setOrders]         = useState([]);
  const [scheduleData, setSchedule] = useState([]);
  const [loading, setLoading]       = useState(false);
  const [schedLoading, setSchedLoad] = useState(false);
  const [startDate, setStart]       = useState(() => isoDay(new Date()));
  const [endDate, setEnd]           = useState(() => isoDay(new Date(Date.now() + 13 * 86400000)));
  const [dlg, setDlg]               = useState(null);   // { mode: 'add'|'edit', wc }
  const [form, setForm]             = useState(EMPTY_WC);
  const [saving, setSaving]         = useState(false);
  const [retire, setRetire]         = useState(null);
  const [q, setQ]                   = useState('');
  const [wcFilter, setWcFilter]     = useState('');
  const [stFilter, setStFilter]     = useState('');

  const loadBase = useCallback(async () => {
    setLoading(true);
    try {
      const [wcRes, ordersRes] = await Promise.allSettled([
        api.get('/bom/work-centres'),
        api.get('/production/orders'),
      ]);
      if (wcRes.status === 'fulfilled') setWCs(Array.isArray(wcRes.value.data) ? wcRes.value.data : []);
      if (ordersRes.status === 'fulfilled') {
        const raw = Array.isArray(ordersRes.value.data) ? ordersRes.value.data : [];
        setOrders(raw.filter(o => ['planned', 'released', 'in_progress', 'on_hold'].includes(o.status)));
      }
    } finally { setLoading(false); }
  }, []);

  const fetchSchedule = useCallback(async (from, to) => {
    if (!from || !to || to < from) { setSchedule([]); return; }
    setSchedLoad(true);
    try {
      const res = await api.get('/production/work-centres/schedule', { params: { from_date: from, to_date: to } });
      setSchedule(Array.isArray(res.data) ? res.data : []);
    } catch (e) {
      setSchedule([]);
      toast.error(e.response?.data?.error || 'Could not load the daily load');
    } finally { setSchedLoad(false); }
  }, [toast]);

  useEffect(() => { loadBase(); }, [loadBase]);
  useEffect(() => { fetchSchedule(startDate, endDate); }, [fetchSchedule, startDate, endDate]);

  const openAdd = () => { setForm({ ...EMPTY_WC }); setDlg({ mode: 'add' }); };
  const openEdit = (wc) => {
    setForm({
      name: wc.name || '', department: wc.department || '',
      ...Object.fromEntries(WC_FIELDS.map(([k]) => [k, wc[k] ?? ''])),
    });
    setDlg({ mode: 'edit', wc });
  };

  const save = async () => {
    if (!form.name.trim()) return toast.error('Name is required');
    const body = { name: form.name.trim(), department: form.department || null };
    for (const [k] of WC_FIELDS) if (form[k] !== '' && form[k] != null) body[k] = Number(form[k]);
    setSaving(true);
    try {
      if (dlg.mode === 'add') await api.post('/bom/work-centres', body);
      else await api.put(`/bom/work-centres/${dlg.wc.id}`, body);
      toast.success(dlg.mode === 'add' ? `Work centre "${body.name}" added` : `${body.name} updated`);
      setDlg(null);
      loadBase(); fetchSchedule(startDate, endDate);
    } catch (e) { toast.error(e.response?.data?.error || 'Save failed'); } finally { setSaving(false); }
  };

  const doRetire = async () => {
    const wc = retire; setRetire(null);
    try {
      await api.delete(`/bom/work-centres/${wc.id}`);
      toast.success(`${wc.name} retired`);
      loadBase();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not retire the work centre'); }
  };

  const overloads = useMemo(() => scheduleData.filter(r => num(r.planned_hours) > num(r.capacity_hours)), [scheduleData]);

  const chartData = useMemo(() => {
    const byDate = {};
    scheduleData.forEach(row => {
      if (!byDate[row.date]) byDate[row.date] = { date: fmtDate(row.date) };
      byDate[row.date][row.work_centre_name] = row.utilization_pct;
    });
    return Object.keys(byDate).sort().map(k => byDate[k]);
  }, [scheduleData]);

  const chartWCs = useMemo(() => {
    const peak = new Map();
    scheduleData.forEach(r => peak.set(r.work_centre_name, Math.max(peak.get(r.work_centre_name) || 0, num(r.utilization_pct))));
    return [...peak.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n]) => n);
  }, [scheduleData]);

  const needle = q.trim().toLowerCase();
  const shownOrders = orders.filter(o =>
    (!wcFilter || (o.work_centre_name || '') === wcFilter) &&
    (!stFilter || o.status === stFilter) &&
    (!needle || [o.production_order_no, o.product_name, o.batch_number].filter(Boolean).join(' ').toLowerCase().includes(needle)));
  const orderWCs = [...new Set(orders.map(o => o.work_centre_name).filter(Boolean))].sort();

  return (
    <PageShell dock={
      <PageHero
        icon={Factory}
        eyebrow="Production"
        title="Work Centres"
        subtitle="Capacity, load and the open orders behind it · add, edit or retire centres here"
        actions={!readOnly && <button className="plh-cta" onClick={openAdd}>+ Add Work Centre</button>}
      />
    }>

      {/* ── Work centre register ── */}
      <div style={{ background: '#fff', border: '1px solid #e9e4ff', borderRadius: 12, overflow: 'hidden', marginBottom: 20 }}>
        <div style={{ padding: '14px 18px', borderBottom: '1px solid #e9e4ff', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontWeight: 700, color: '#4c1d95', fontSize: 14 }}>Work Centres</span>
          <span style={{ fontSize: 12, color: '#9ca3af' }}>Weekly capacity = hours/day × efficiency × machines × working days · load = remaining hours of open operations</span>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr style={{ background: '#f5f3ff' }}>
              {['Name', 'Department', 'Hrs/day', 'Eff %', 'Days/wk', 'Machines', 'Cost/hr', 'Capacity/wk', 'Open load', 'Utilisation', 'Open ops', 'Routing steps', ''].map(h => <th key={h} style={th}>{h}</th>)}
            </tr></thead>
            <tbody>
              {workCentres.map(wc => (
                <tr key={wc.id} style={{ cursor: readOnly ? 'default' : 'pointer' }} onClick={() => !readOnly && openEdit(wc)} title={readOnly ? '' : 'Edit'}>
                  <td style={{ ...td, fontWeight: 700, color: '#1f2937' }}>{wc.name}</td>
                  <td style={td}>{wc.department || '—'}</td>
                  <td style={td}>{num(wc.capacity_hours_per_day)}</td>
                  <td style={td}>{num(wc.efficiency_pct)}</td>
                  <td style={td}>{num(wc.working_days_per_week)}</td>
                  <td style={td}>{num(wc.num_machines)}</td>
                  <td style={td}>₹{num(wc.cost_per_hour).toLocaleString('en-IN')}</td>
                  <td style={td}>{num(wc.week_capacity_hrs)}h</td>
                  <td style={td}>{num(wc.total_load_hrs)}h</td>
                  <td style={{ ...td, minWidth: 130 }}><UtilizationBar pct={num(wc.utilization_pct)} /></td>
                  <td style={td}>{wc.open_operations ?? 0}</td>
                  <td style={td}>{wc.routing_steps ?? 0}</td>
                  <td style={td} onClick={e => e.stopPropagation()}>
                    {!readOnly && (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button onClick={() => openEdit(wc)} style={{ padding: '3px 10px', background: '#ede9fe', color: '#6B3FDB', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>Edit</button>
                        <button onClick={() => setRetire(wc)} style={{ padding: '3px 10px', background: '#fee2e2', color: '#991b1b', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>Retire</button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
              {!loading && workCentres.length === 0 && (
                <tr><td colSpan={13} style={{ ...td, textAlign: 'center', color: '#9ca3af', padding: 24 }}>No work centres yet. Use <strong>+ Add Work Centre</strong>.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── Daily load ── */}
      <div style={{ background: '#fff', border: '1px solid #e9e4ff', borderRadius: 12, padding: 20, marginBottom: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
          <div>
            <h3 style={{ margin: '0 0 2px', color: '#4c1d95', fontSize: 15 }}>Daily Load</h3>
            <p style={{ margin: 0, color: '#9ca3af', fontSize: 12 }}>Each order's remaining hours spread over its planned dates · dashed line = 100% of a day's capacity</p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
            <label style={{ fontSize: 11, color: '#6b7280' }}>From
              <input type="date" value={startDate} onChange={e => setStart(e.target.value)} style={{ display: 'block', padding: '6px 10px', border: '1px solid #e9e4ff', borderRadius: 7, fontSize: 13 }} /></label>
            <label style={{ fontSize: 11, color: '#6b7280' }}>To
              <input type="date" value={endDate} min={startDate} onChange={e => setEnd(e.target.value)} style={{ display: 'block', padding: '6px 10px', border: '1px solid #e9e4ff', borderRadius: 7, fontSize: 13 }} /></label>
          </div>
        </div>
        {overloads.length > 0 && (
          <div style={{ background: '#fee2e2', border: '1px solid #fecaca', borderRadius: 10, padding: '10px 14px', marginBottom: 14 }}>
            <div style={{ fontWeight: 700, color: '#dc2626', fontSize: 13, marginBottom: 4 }}>{overloads.length} overloaded day{overloads.length > 1 ? 's' : ''}</div>
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: '#374151', lineHeight: 1.7 }}>
              {overloads.slice(0, 10).map((r, i) => (
                <li key={i}><strong>{r.work_centre_name}</strong>: {fmtDate(r.date)} — {r.planned_hours}h planned, {r.capacity_hours}h capacity ({r.utilization_pct}%)</li>
              ))}
              {overloads.length > 10 && <li>…and {overloads.length - 10} more</li>}
            </ul>
          </div>
        )}
        {schedLoading ? (
          <div style={{ height: 240, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#6B3FDB', fontSize: 13 }}>Loading…</div>
        ) : endDate < startDate ? (
          <div style={{ height: 120, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#dc2626', fontSize: 13 }}>"To" is before "From".</div>
        ) : chartData.length === 0 ? (
          <div style={{ height: 160, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#9ca3af', fontSize: 13 }}>No open operations fall in this range.</div>
        ) : (
          <div style={{ height: 260 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chartData} margin={{ top: 4, right: 16, left: 0, bottom: 4 }}>
                <XAxis dataKey="date" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} tickFormatter={v => `${v}%`} />
                <Tooltip formatter={(value, name) => [`${value}%`, name]} />
                <Legend />
                <ReferenceLine y={100} stroke="#dc2626" strokeDasharray="6 3" />
                {chartWCs.map((name, i) => (
                  <Bar key={name} dataKey={name} fill={CHART_COLORS[i % CHART_COLORS.length]} radius={[3, 3, 0, 0]} maxBarSize={36} />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      {/* ── Open orders ── */}
      <div style={{ background: '#fff', border: '1px solid #e9e4ff', borderRadius: 12, overflow: 'hidden' }}>
        <div style={{ padding: '12px 18px', borderBottom: '1px solid #e9e4ff', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <span style={{ fontWeight: 700, color: '#4c1d95', fontSize: 14 }}>Open Production Orders <span style={{ fontWeight: 400, color: '#9ca3af', fontSize: 12 }}>({shownOrders.length}{shownOrders.length !== orders.length ? ` of ${orders.length}` : ''})</span></span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search order, product, batch…" style={{ padding: '6px 10px', border: '1px solid #e9e4ff', borderRadius: 7, fontSize: 13, minWidth: 200 }} />
            <select aria-label="Work centre" value={wcFilter} onChange={e => setWcFilter(e.target.value)} style={{ padding: '6px 10px', border: '1px solid #e9e4ff', borderRadius: 7, fontSize: 13 }}>
              <option value="">All work centres</option>{orderWCs.map(w => <option key={w} value={w}>{w}</option>)}
            </select>
            <select aria-label="Status" value={stFilter} onChange={e => setStFilter(e.target.value)} style={{ padding: '6px 10px', border: '1px solid #e9e4ff', borderRadius: 7, fontSize: 13 }}>
              <option value="">All statuses</option>{['planned', 'released', 'in_progress', 'on_hold'].map(s => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
            </select>
          </div>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr style={{ background: '#f5f3ff' }}>
              {['Order', 'Product', 'Qty', 'Work Centre', 'Start', 'End', 'Total Std Hrs', 'Hrs Remaining', 'Status'].map(h => <th key={h} style={th}>{h}</th>)}
            </tr></thead>
            <tbody>
              {shownOrders.map(o => (
                <tr key={o.id}>
                  <td style={{ ...td, fontWeight: 600, color: '#6B3FDB' }}>{o.production_order_no}</td>
                  <td style={td}>{o.product_name}</td>
                  <td style={{ ...td, fontWeight: 700 }}>{o.quantity_planned}</td>
                  <td style={td}>{o.work_centre_name || '—'}</td>
                  <td style={td}>{o.planned_start_date ? fmtDate(o.planned_start_date) : '—'}</td>
                  <td style={td}>{o.planned_end_date ? fmtDate(o.planned_end_date) : '—'}</td>
                  <td style={td}>{num(o.total_std_hrs) > 0 ? `${num(o.total_std_hrs).toFixed(1)}h` : '—'}</td>
                  <td style={{ ...td, fontWeight: 600 }}>{num(o.remaining_hrs) > 0 ? `${num(o.remaining_hrs).toFixed(1)}h` : '—'}</td>
                  <td style={td}>{String(o.status || '').replace('_', ' ')}</td>
                </tr>
              ))}
              {!loading && shownOrders.length === 0 && <tr><td colSpan={9} style={{ ...td, textAlign: 'center', color: '#9ca3af', padding: 20 }}>{orders.length ? 'No orders match the filter.' : 'No open production orders.'}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {dlg && (
        <Dialog title={dlg.mode === 'add' ? 'Add Work Centre' : `Edit ${dlg.wc.name}`} onClose={() => setDlg(null)} width={560}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
            <div><label style={lbl}>Name *</label><input style={inp} value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. Welding Station" /></div>
            <div><label style={lbl}>Department</label><input style={inp} value={form.department} onChange={e => setForm(f => ({ ...f, department: e.target.value }))} /></div>
            {WC_FIELDS.map(([k, label, hint]) => (
              <div key={k}><label style={lbl}>{label}{hint ? <span style={{ fontWeight: 400, color: '#9ca3af' }}> · {hint}</span> : null}</label>
                <input type="number" step="any" style={inp} value={form[k]} onChange={e => setForm(f => ({ ...f, [k]: e.target.value }))}
                  placeholder={k === 'capacity_hours_per_day' && dlg.mode === 'add' ? 'from Production Settings' : ''} /></div>
            ))}
          </div>
          <p style={{ fontSize: 11.5, color: '#9ca3af', margin: '0 0 16px' }}>
            Weekly capacity = {num(form.capacity_hours_per_day) || '?'} h × {num(form.efficiency_pct) || '?'}% × {num(form.num_machines) || '?'} machine(s) × {num(form.working_days_per_week) || '?'} days
            {num(form.capacity_hours_per_day) ? ` = ${Math.round(num(form.capacity_hours_per_day) * num(form.efficiency_pct) / 100 * num(form.num_machines) * num(form.working_days_per_week) * 10) / 10} h` : ''}
          </p>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button onClick={() => setDlg(null)} style={{ padding: '8px 16px', border: '1px solid #e5e7eb', borderRadius: 8, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Cancel</button>
            <button onClick={save} disabled={saving} style={{ padding: '8px 20px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>{saving ? 'Saving…' : 'Save'}</button>
          </div>
        </Dialog>
      )}

      {retire && (
        <Dialog title={`Retire ${retire.name}?`} onClose={() => setRetire(null)} width={420}>
          <p style={{ fontSize: 13, color: '#6b7280', margin: '0 0 18px' }}>
            It stops appearing in pickers and planning. A centre with open operations can't be retired until they are finished or moved.
            {retire.routing_steps ? ` ${retire.routing_steps} active routing step(s) still point at it — update those BOMs afterwards.` : ''}
          </p>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button onClick={() => setRetire(null)} style={{ padding: '8px 16px', border: '1px solid #e5e7eb', borderRadius: 8, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Keep</button>
            <button onClick={doRetire} style={{ padding: '8px 20px', background: '#991b1b', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>Retire</button>
          </div>
        </Dialog>
      )}
    </PageShell>
  );
}
