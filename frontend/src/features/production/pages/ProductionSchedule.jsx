// frontend/src/features/production/pages/ProductionSchedule.jsx
//
// Production Schedule (2026-11-30) — the finite schedule as a Gantt.
//
// Drives /production/schedule (finite scheduler in productionScheduler.service.js):
//   - Gantt: one row per machine of every work centre, each operation a bar at
//     its scheduled start/end, working hours shaded so gaps read as off-shift.
//   - Compare rules: previews every sequencing rule (nothing saved) and shows
//     late operations / finish time for each, so the planner picks with numbers.
//   - Re-sequence: commits the chosen rule — writes start/end/sequence onto the
//     operations the shop floor works from.
//   - Machine queues: the same schedule as a list, in run order per work centre.
//   - Steps with no work centre are listed — they cannot be scheduled.
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { CalendarClock, ListOrdered, AlertTriangle, Timer, Factory, Play, Eye, X } from 'lucide-react';
import { useToast } from '@/context/ToastContext';
import api from '@/services/api/client';
import { fmtDate, formatDateTime, formatTime } from '@/utils/dateFormatter';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen } from '@/components/pulse-ui';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const ZOOMS = [
  { id: 7, label: '1 week', pxPerDay: 150 },
  { id: 14, label: '2 weeks', pxPerDay: 90 },
  { id: 28, label: '4 weeks', pxPerDay: 48 },
  { id: 56, label: '8 weeks', pxPerDay: 26 },
];
// Series colours for orders (chart palette — blue allowed for chart series).
const ORDER_COLORS = ['#6B3FDB', '#2563eb', '#0d9488', '#c2410c', '#9333ea', '#0369a1', '#4d7c0f', '#be185d'];
const LANE_H = 34;
const LABEL_W = 190;

const card = { background: 'var(--color-background-primary, #fff)', border: '1px solid var(--color-border, #e5e7eb)', borderRadius: 12, padding: 16 };
const th = { textAlign: 'left', padding: '8px 10px', fontSize: 11, color: 'var(--color-text-secondary)', fontWeight: 700, textTransform: 'uppercase', borderBottom: '2px solid var(--color-border)', whiteSpace: 'nowrap' };
const td = { padding: '8px 10px', fontSize: 13, color: 'var(--color-text)', borderBottom: '1px solid var(--color-border-tertiary, #f3f4f6)', whiteSpace: 'nowrap' };
const inputS = { display: 'block', marginTop: 3, padding: '7px 10px', border: '1px solid var(--color-border)', borderRadius: 8, fontSize: 13, background: '#fff' };
const pill = (bg, fg) => ({ background: bg, color: fg, padding: '2px 8px', borderRadius: 20, fontSize: 11, fontWeight: 700, display: 'inline-block' });

const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const hrs = (ms) => Math.round((ms / HOUR) * 10) / 10;
function fmtHours(h) {
  const n = Number(h) || 0;
  if (n < 48) return `${Math.round(n * 10) / 10} h`;
  return `${Math.round((n / 24) * 10) / 10} days`;
}
function isWorkingDay(d, wd) {
  const dow = d.getDay();
  if (wd >= 7) return true;
  if (wd === 6) return dow !== 0;
  return dow !== 0 && dow !== 6;
}
function orderColor(orderId) { return ORDER_COLORS[Math.abs(Number(orderId) || 0) % ORDER_COLORS.length]; }

/** Normalise an op from either the committed schedule or a preview. */
function normalise(op) {
  const s = new Date(op.scheduled_start);
  const e = new Date(op.scheduled_end);
  return { ...op, _s: s, _e: e };
}

/** Pack ops of one work centre into machine lanes (first lane free wins). */
function packLanes(ops, machines) {
  const lanes = Array.from({ length: Math.max(1, machines) }, () => []);
  const sorted = [...ops].sort((a, b) => a._s - b._s);
  for (const op of sorted) {
    let lane = lanes.findIndex(l => !l.length || l[l.length - 1]._e <= op._s);
    if (lane < 0) { lanes.push([]); lane = lanes.length - 1; }
    lanes[lane].push(op);
  }
  return lanes;
}

export default function ProductionSchedule({ embedded = false }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState('');
  const [rule, setRule] = useState('edd');
  const [horizon, setHorizon] = useState(60);
  const [zoom, setZoom] = useState(14);
  const [busy, setBusy] = useState('');            // 'compare' | 'commit' | ''
  const [comparison, setComparison] = useState(null);
  const [preview, setPreview] = useState(null);    // a preview result being shown on the Gantt
  const [view, setView] = useState('gantt');
  const [wcFilter, setWcFilter] = useState('all');
  const [openOp, setOpenOp] = useState(null);

  const load = useCallback(async () => {
    setLoading(true); setLoadErr('');
    try { setData((await api.get('/production/schedule')).data); }
    catch (e) { setLoadErr(e.response?.data?.error || 'Could not load the schedule.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const rules = data?.rules?.length ? data.rules : [
    { id: 'edd', label: 'Earliest due date' }, { id: 'spt', label: 'Shortest operation first' },
    { id: 'priority', label: 'Order priority, then due date' }];
  const ruleLabel = (id) => rules.find(r => r.id === id)?.label || id;

  const compareRules = async () => {
    setBusy('compare');
    try {
      const results = await Promise.all(rules.map(r =>
        api.post('/production/schedule/sequence', { rule: r.id, horizon_days: Number(horizon), preview: true })
          .then(res => res.data)));
      setComparison(results);
    } catch (e) { toast.error(e.response?.data?.error || 'Could not compare rules.'); }
    finally { setBusy(''); }
  };

  const commit = async (useRule = rule) => {
    setBusy('commit');
    try {
      const { data: out } = await api.post('/production/schedule/sequence', { rule: useRule, horizon_days: Number(horizon) });
      toast.success(`Schedule ${out.run?.run_no || ''} saved — ${out.operations} operation(s), ${out.late_operations} late.`);
      setPreview(null); setComparison(null); setRule(useRule);
      await load();
    } catch (e) {
      toast.error(e.response?.status === 403 ? 'You can view the schedule but not change it.' : (e.response?.data?.error || 'Re-sequence failed.'));
    } finally { setBusy(''); }
  };

  // What the Gantt / list shows: a preview if one is open, else the committed schedule.
  const ops = useMemo(() => {
    const src = preview ? preview.scheduled : (data?.operations || []);
    return src.map(normalise).filter(o => !Number.isNaN(o._s.getTime()));
  }, [preview, data]);

  const centres = useMemo(() => {
    const byId = new Map((data?.work_centres || []).map(w => [Number(w.id), { ...w, ops: [] }]));
    for (const o of ops) {
      const k = Number(o.work_centre_id);
      if (!byId.has(k)) byId.set(k, { id: k, name: o.work_centre_name || `Work centre ${k}`, hours_per_day: 8, day_start_hour: 9, working_days_per_week: 5, machines: 1, ops: [] });
      byId.get(k).ops.push(o);
    }
    return [...byId.values()]
      .filter(c => wcFilter === 'all' || String(c.id) === wcFilter)
      .sort((a, b) => (b.ops.length > 0) - (a.ops.length > 0) || String(a.name).localeCompare(String(b.name)));
  }, [data, ops, wcFilter]);

  const summary = useMemo(() => {
    const late = ops.filter(o => o.late);
    const lateOrders = new Set(late.map(o => o.production_order_id)).size;
    const now = Date.now();
    const lastEnd = ops.reduce((m, o) => Math.max(m, o._e.getTime()), now);
    return { count: ops.length, late: late.length, lateOrders, finish: ops.length ? new Date(lastEnd) : null,
      centres: new Set(ops.map(o => o.work_centre_id)).size };
  }, [ops]);

  const run = data?.latest_run;
  const unscheduled = preview ? (preview.unscheduled || []) : (data?.unscheduled || []);

  return (
    <PageShell embedded={embedded} dock={
      <PageHero
        icon={CalendarClock}
        eyebrow="Production"
        title="Production Schedule"
        subtitle="Which job runs on which machine, and when — finite capacity, routing order respected"
      />
    }>
      {/* Controls */}
      <div style={{ ...card, display: 'flex', gap: 14, alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: 16 }}>
        <label style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>Sequencing rule
          <select value={rule} onChange={e => setRule(e.target.value)} style={{ ...inputS, minWidth: 220 }}>
            {rules.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
          </select>
        </label>
        <label style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>Horizon (days)
          <input type="number" min={1} max={365} value={horizon} onChange={e => setHorizon(e.target.value)} style={{ ...inputS, width: 90 }} />
        </label>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="pulse-btn-secondary" onClick={compareRules} disabled={!!busy}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Eye size={15} />{busy === 'compare' ? 'Comparing…' : 'Compare rules'}
          </button>
          <button className="pulse-btn-primary" onClick={() => commit()} disabled={!!busy}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Play size={15} />{busy === 'commit' ? 'Saving…' : 'Re-sequence & save'}
          </button>
        </div>
        <div style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--color-text-secondary)', textAlign: 'right' }}>
          {run ? <>Saved schedule <b style={{ color: 'var(--color-text)' }}>{run.run_no}</b> · {ruleLabel(run.rule)}<br />
            by {run.run_by_name || '—'} · {formatDateTime(run.created_at)}</> : 'No schedule saved yet'}
        </div>
      </div>

      {/* Rule comparison */}
      {comparison && (
        <div style={{ ...card, marginBottom: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <h3 style={{ margin: 0 }}>Rule comparison <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--color-text-secondary)' }}>— preview, nothing saved</span></h3>
            <button className="pulse-btn-secondary" onClick={() => setComparison(null)} aria-label="Close comparison"><X size={14} /></button>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>{['Rule', 'Operations', 'Late operations', 'Late orders', 'All work done in', ''].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
              <tbody>
                {comparison.map(c => {
                  const lates = comparison.map(x => x.late_operations);
                  const best = Math.min(...lates);
                  // Only call out a winner when the rules actually differ.
                  const wins = c.late_operations === best && lates.some(l => l !== best);
                  return (
                    <tr key={c.rule}>
                      <td style={{ ...td, fontWeight: 600 }}>{c.rule_label}{wins && <span style={{ ...pill('var(--color-success-bg, #dcfce7)', 'var(--color-success)'), marginLeft: 8 }}>fewest late</span>}</td>
                      <td style={td}>{c.operations}</td>
                      <td style={{ ...td, color: c.late_operations ? 'var(--color-danger)' : 'var(--color-success)', fontWeight: 700 }}>{c.late_operations}</td>
                      <td style={td}>{c.late_orders}</td>
                      <td style={td}>{fmtHours(c.makespan_hours)}</td>
                      <td style={{ ...td, textAlign: 'right' }}>
                        <button className="pulse-btn-secondary" style={{ marginRight: 6 }} onClick={() => { setPreview(c); setView('gantt'); }}>Show</button>
                        <button className="pulse-btn-primary" disabled={!!busy} onClick={() => commit(c.rule)}>Use this rule</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {preview && (
        <div style={{ ...card, marginBottom: 16, background: 'var(--color-warning-bg, #ede9fe)', borderColor: 'var(--color-primary)', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <Eye size={18} color="var(--color-primary)" />
          <span style={{ fontSize: 13 }}><b>Previewing “{preview.rule_label}”.</b> Not saved — the shop floor still sees the saved schedule.</span>
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
            <button className="pulse-btn-secondary" onClick={() => setPreview(null)}>Back to saved</button>
            <button className="pulse-btn-primary" disabled={!!busy} onClick={() => commit(preview.rule)}>Save this schedule</button>
          </span>
        </div>
      )}

      <StatBand cols={4}>
        <Stat icon={ListOrdered} label="Operations scheduled" value={summary.count} sub={`${summary.centres} work centre(s)`} index={0} />
        <Stat icon={AlertTriangle} label="Late operations" value={summary.late} tone={summary.late ? 'danger' : 'success'}
          sub={summary.late ? `${summary.lateOrders} order(s) miss their due date` : 'All on time'} warn={summary.late > 0} index={1} />
        <Stat icon={Timer} label="All work done by" value={summary.finish ? fmtDate(summary.finish) : '—'}
          sub={summary.finish ? formatTime(summary.finish) : ''} tone="info" index={2} />
        <Stat icon={Factory} label="Can't be scheduled" value={unscheduled.length} tone={unscheduled.length ? 'warning' : 'neutral'}
          sub={unscheduled.length ? 'Steps with no work centre' : 'Every open step has a work centre'} index={3} />
      </StatBand>

      {/* View switch */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '16px 0 10px', flexWrap: 'wrap' }}>
        {[['gantt', 'Gantt'], ['queues', 'Machine queues'], ['unscheduled', `Can't schedule (${unscheduled.length})`]].map(([id, label]) => (
          <button key={id} onClick={() => setView(id)} className={view === id ? 'pulse-btn-primary' : 'pulse-btn-secondary'}>{label}</button>
        ))}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <select value={wcFilter} onChange={e => setWcFilter(e.target.value)} style={{ ...inputS, marginTop: 0 }} aria-label="Work centre">
            <option value="all">All work centres</option>
            {(data?.work_centres || []).map(w => <option key={w.id} value={String(w.id)}>{w.name}</option>)}
          </select>
          {view === 'gantt' && (
            <select value={zoom} onChange={e => setZoom(Number(e.target.value))} style={{ ...inputS, marginTop: 0 }} aria-label="Zoom">
              {ZOOMS.map(z => <option key={z.id} value={z.id}>{z.label}</option>)}
            </select>
          )}
        </span>
      </div>

      {loading && <div style={{ ...card, color: 'var(--color-text-secondary)' }}>Loading schedule…</div>}
      {!loading && loadErr && <div style={{ ...card, color: 'var(--color-danger)' }}>{loadErr} <button className="pulse-btn-secondary" onClick={load}>Retry</button></div>}

      {!loading && !loadErr && view === 'gantt' && (
        ops.length === 0
          ? <div style={{ ...card, color: 'var(--color-text-secondary)', fontSize: 13 }}>
              {run ? 'Nothing open on the saved schedule.' : 'No schedule yet.'} Press <b>Re-sequence &amp; save</b> to schedule every open operation.
            </div>
          : <Gantt centres={centres} zoom={ZOOMS.find(z => z.id === zoom) || ZOOMS[1]} onOpen={setOpenOp} />
      )}

      {!loading && !loadErr && view === 'queues' && <Queues centres={centres} onOpen={setOpenOp} />}

      {!loading && !loadErr && view === 'unscheduled' && (
        <div style={card}>
          <p style={{ margin: '0 0 10px', fontSize: 13, color: 'var(--color-text-secondary)' }}>
            These open steps have no work centre, so no machine time can be booked for them. Set the work centre on the routing step (or on the order’s operation) and re-sequence.
          </p>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>{['Order', 'Product', 'Step', 'Operation', 'Status', 'Why'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
              <tbody>
                {unscheduled.map(u => (
                  <tr key={u.id}>
                    <td style={{ ...td, fontWeight: 600 }}>{u.production_order_no}</td>
                    <td style={td}>{u.product_name || '—'}</td>
                    <td style={td}>{u.step_no}</td>
                    <td style={td}>{u.operation}</td>
                    <td style={td}>{u.status}</td>
                    <td style={{ ...td, color: 'var(--color-warning)' }}>{u.reason}</td>
                  </tr>
                ))}
                {unscheduled.length === 0 && <tr><td colSpan={6} style={{ ...td, color: 'var(--color-text-secondary)' }}>Every open step has a work centre.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {openOp && (
        <RecordDialog
          title={`${openOp.production_order_no} · step ${openOp.step_no}`}
          subtitle={openOp.operation}
          badge={openOp.late ? <span style={pill('var(--color-danger-bg)', 'var(--color-danger)')}>Late</span> : <span style={pill('var(--color-success-bg, #dcfce7)', 'var(--color-success)')}>On time</span>}
          onClose={() => setOpenOp(null)}
          fields={[
            ['Product', openOp.product_name || '—'],
            ['Work centre', openOp.work_centre_name || '—'],
            ['Sequence on machine', openOp.scheduled_seq ? `#${openOp.scheduled_seq}` : '—'],
            ['Starts', formatDateTime(openOp._s)],
            ['Ends', formatDateTime(openOp._e)],
            ['Machine time needed', openOp.hours != null ? `${openOp.hours} h (setup + time per unit × qty left)` : `${hrs(openOp._e - openOp._s)} h elapsed`],
            ['Due', openOp.due_date ? fmtDate(openOp.due_date) : 'No due date'],
            ['Priority', openOp.priority || '—'],
            ['Step status', openOp.status || '—'],
            ['Std time per unit', openOp.std_time_hrs != null ? `${Number(openOp.std_time_hrs)} h` : '—'],
          ]}
        />
      )}
    </PageShell>
  );
}

function Gantt({ centres, zoom, onOpen }) {
  const scrollRef = useRef(null);
  const today = startOfDay(new Date());
  const days = zoom.id;
  const px = zoom.pxPerDay;
  const end = new Date(today.getTime() + days * DAY);
  const width = days * px;
  const x = (d) => ((d - today) / DAY) * px;
  const dayList = Array.from({ length: days }, (_, i) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + i));
  const nowX = x(new Date());
  const hidden = centres.reduce((n, c) => n + c.ops.filter(o => o._s >= end).length, 0);

  return (
    <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
      <div ref={scrollRef} style={{ overflowX: 'auto' }}>
        <div style={{ minWidth: LABEL_W + width, position: 'relative' }}>
          {/* Day header */}
          <div style={{ display: 'flex', position: 'sticky', top: 0, zIndex: 2, background: 'var(--color-background-primary, #fff)', borderBottom: '2px solid var(--color-border)' }}>
            <div style={{ width: LABEL_W, flex: '0 0 auto', padding: '8px 12px', fontSize: 11, fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase', position: 'sticky', left: 0, background: 'var(--color-background-primary, #fff)', zIndex: 3, borderRight: '1px solid var(--color-border)' }}>Work centre · machine</div>
            {dayList.map(d => {
              const weekend = d.getDay() === 0 || d.getDay() === 6;
              return (
                <div key={d.getTime()} style={{ width: px, flex: '0 0 auto', padding: '8px 4px', fontSize: 11, textAlign: 'center', color: weekend ? 'var(--color-text-muted)' : 'var(--color-text-secondary)', borderLeft: '1px solid var(--color-border-tertiary, #f3f4f6)', whiteSpace: 'nowrap', overflow: 'hidden' }}>
                  {px >= 60 ? fmtDate(d) : `${d.getDate()}`}
                </div>
              );
            })}
          </div>

          {centres.map(c => {
            const lanes = packLanes(c.ops, c.machines);
            return lanes.map((lane, li) => (
              <div key={`${c.id}-${li}`} style={{ display: 'flex', height: LANE_H, borderBottom: li === lanes.length - 1 ? '1px solid var(--color-border)' : '1px dashed var(--color-border-tertiary, #f3f4f6)' }}>
                <div style={{ width: LABEL_W, flex: '0 0 auto', padding: '0 12px', display: 'flex', alignItems: 'center', fontSize: 12, position: 'sticky', left: 0, background: 'var(--color-background-primary, #fff)', zIndex: 1, borderRight: '1px solid var(--color-border)', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}
                  title={`${c.name} — ${c.hours_per_day} h/day from ${String(c.day_start_hour).padStart(2, '0')}:00, ${c.working_days_per_week} days/week`}>
                  {li === 0 ? <b style={{ color: 'var(--color-text)' }}>{c.name}</b> : null}
                  {lanes.length > 1 && <span style={{ marginLeft: li === 0 ? 6 : 0, color: 'var(--color-text-muted)' }}>{li === 0 ? `· M${li + 1}` : `M${li + 1}`}</span>}
                  {li === 0 && c.ops.length === 0 && <span style={{ marginLeft: 6, color: 'var(--color-text-muted)' }}>· idle</span>}
                </div>
                <div style={{ position: 'relative', width, flex: '0 0 auto' }}>
                  {/* Working-hours bands */}
                  {dayList.map(d => isWorkingDay(d, c.working_days_per_week) && (
                    <div key={d.getTime()} style={{ position: 'absolute', top: 0, bottom: 0,
                      left: x(new Date(d.getTime() + c.day_start_hour * HOUR)), width: (Math.min(c.hours_per_day, 24) / 24) * px,
                      background: '#f1edfd' }} />
                  ))}
                  {lane.filter(o => o._e > today && o._s < end).map(o => {
                    const left = Math.max(0, x(o._s));
                    const w = Math.max(3, Math.min(width, x(o._e)) - left);
                    const col = orderColor(o.production_order_id);
                    return (
                      <button key={o.id} type="button" onClick={() => onOpen(o)}
                        title={`${o.production_order_no} · step ${o.step_no} ${o.operation}\n${formatDateTime(o._s)} → ${formatDateTime(o._e)}${o.due_date ? `\nDue ${fmtDate(o.due_date)}` : ''}${o.late ? '\nLATE' : ''}`}
                        style={{ position: 'absolute', top: 5, height: LANE_H - 10, left, width: w, background: col, color: '#fff',
                          border: o.late ? '2px solid var(--color-danger)' : 'none', boxShadow: o.late ? '0 0 0 1px #fff inset' : 'none',
                          borderRadius: 5, fontSize: 11, fontWeight: 600, padding: '0 5px', overflow: 'hidden', whiteSpace: 'nowrap',
                          textOverflow: 'ellipsis', cursor: 'pointer', textAlign: 'left' }}>
                        {w > 40 ? `${o.production_order_no} · ${o.step_no}` : ''}
                      </button>
                    );
                  })}
                </div>
              </div>
            ));
          })}

          {/* Now line */}
          {nowX >= 0 && nowX <= width && (
            <div style={{ position: 'absolute', top: 0, bottom: 0, left: LABEL_W + nowX, width: 2, background: 'var(--color-danger)', opacity: 0.6, pointerEvents: 'none' }} />
          )}
        </div>
      </div>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', padding: '10px 14px', fontSize: 11, color: 'var(--color-text-secondary)', borderTop: '1px solid var(--color-border)' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><span style={{ width: 14, height: 10, background: '#f1edfd', border: '1px solid var(--color-border)' }} />Working hours (blank = off shift)</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><span style={{ width: 14, height: 10, borderRadius: 3, background: ORDER_COLORS[0], outline: '2px solid var(--color-danger)' }} />Late (ends after due date)</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><span style={{ width: 2, height: 12, background: 'var(--color-danger)' }} />Now</span>
        <span>Same colour = same order · click a bar for details</span>
        {hidden > 0 && <span style={{ marginLeft: 'auto', color: 'var(--color-warning)' }}>{hidden} operation(s) start after this window — zoom out to see them</span>}
      </div>
    </div>
  );
}

function Queues({ centres, onOpen }) {
  const withOps = centres.filter(c => c.ops.length);
  if (!withOps.length) return <div style={{ ...card, color: 'var(--color-text-secondary)', fontSize: 13 }}>No operations on the schedule.</div>;
  return (
    <div style={{ display: 'grid', gap: 14 }}>
      {withOps.map(c => {
        const list = [...c.ops].sort((a, b) => a._s - b._s);
        const busyH = list.reduce((s, o) => s + (o.hours != null ? Number(o.hours) : 0), 0);
        return (
          <div key={c.id} style={card}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{c.name}</h3>
              <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
                {list.length} operation(s){busyH ? ` · ${Math.round(busyH * 10) / 10} h of work` : ''} · {c.hours_per_day} h/day × {c.machines} machine(s)
              </span>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr>{['#', 'Order', 'Product', 'Step', 'Operation', 'Starts', 'Ends', 'Due', ''].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
                <tbody>
                  {list.map(o => (
                    <tr key={o.id} {...rowOpen(() => onOpen(o))}>
                      <td style={{ ...td, fontWeight: 700 }}>{o.scheduled_seq ?? '—'}</td>
                      <td style={{ ...td, fontWeight: 600 }}><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: orderColor(o.production_order_id), marginRight: 6 }} />{o.production_order_no}</td>
                      <td style={td}>{o.product_name || '—'}</td>
                      <td style={td}>{o.step_no}</td>
                      <td style={td}>{o.operation}</td>
                      <td style={td}>{formatDateTime(o._s)}</td>
                      <td style={td}>{formatDateTime(o._e)}</td>
                      <td style={td}>{o.due_date ? fmtDate(o.due_date) : '—'}</td>
                      <td style={td}>{o.late
                        ? <span style={pill('var(--color-danger-bg)', 'var(--color-danger)')}>Late</span>
                        : String(o.status).toLowerCase() === 'in_progress'
                          ? <span style={pill('var(--color-info-bg, #dbeafe)', 'var(--color-info, #1d4ed8)')}>Running</span>
                          : <span style={pill('var(--color-success-bg, #dcfce7)', 'var(--color-success)')}>On time</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}
    </div>
  );
}
