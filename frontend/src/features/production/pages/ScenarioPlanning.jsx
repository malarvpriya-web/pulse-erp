// frontend/src/features/production/pages/ScenarioPlanning.jsx
//
// What-if planning: run the REAL MRP and CRP engines against temporarily
// adjusted inputs, then reverse them.
//
// This is deliberately not a parallel simulator. A separate simulation path
// drifts from the plan it is being compared against — slowly, silently, and
// usually in the direction that makes the scenario look better. Running the
// production engines against adjusted inputs costs more and is the only way the
// comparison stays honest.
//
// Booked maintenance downtime lives here too, because that is what it is: a
// change to available capacity. Downtime is capped at productive hours — a
// two-day service on a line that runs 16 hours a day removes 32 hours, not 48,
// and the uncapped version zeroed the work centre instead of halving it.
import { useState } from 'react';
import { GitBranch } from 'lucide-react';
import { useToast } from '@/context/ToastContext';
import { fmtDate } from '@/utils/dateFormatter';
import api from '@/services/api/client';
import { PageHero, PageShell } from '@/components/pulse-ui';
import {
  KPI, Panel, Pill, Tabs, DataTable, useFetch,
  card, btnP, btnS, input, INK, MUT, fmt, inr, pct,
} from '@/features/_shared/scmKit';

export default function ScenarioPlanning() {
  const toast = useToast();
  const [tab, setTab] = useState('scenarios');
  const [running, setRunning] = useState(false);
  const [form, setForm] = useState({
    name: '', demand_pct: 0, lead_time_days: 0, capacity_pct: 0, horizon_days: 90,
  });

  const scenarios = useFetch('/scm/scenarios');
  const downtime  = useFetch('/scm/downtime');
  const centres   = useFetch('/bom/work-centres');
  const EMPTY_DT = { work_centre_id: '', start_at: '', end_at: '', hours_lost: '', reason: '', probability_pct: 100 };
  const [dt, setDt] = useState(EMPTY_DT);
  const [editDt, setEditDt] = useState(null);
  const [cancelDt, setCancelDt] = useState(null);
  const [detail, setDetail] = useState(null);
  const [sq, setSq] = useState('');
  const toLocal = (v) => (v ? String(new Date(new Date(v).getTime() - new Date(v).getTimezoneOffset() * 60000).toISOString()).slice(0, 16) : '');

  const rows = scenarios.data?.scenarios || (Array.isArray(scenarios.data) ? scenarios.data : []);
  const dtRows = downtime.data?.downtime || (Array.isArray(downtime.data) ? downtime.data : []);

  const run = async () => {
    setRunning(true);
    try {
      const { data } = await api.post('/scm/scenarios/run', {
        name: form.name || `Scenario ${new Date().toISOString().slice(0, 16)}`,
        horizon_days: Number(form.horizon_days),
        adjustments: {
          demand_pct:     Number(form.demand_pct) || 0,
          lead_time_days: Number(form.lead_time_days) || 0,
          capacity_pct:   Number(form.capacity_pct) || 0,
        },
      });
      toast?.success?.('Scenario run against the real engines, then reversed');
      setDetail(data?.scenario ? { ...data.scenario, results: data.results || data.scenario.results } : data);
      scenarios.refetch();
      setTab('result');
    } catch (e) { toast?.error?.(e?.response?.data?.error || e.message); }
    finally { setRunning(false); }
  };

  const open = async (s) => {
    try {
      const { data } = await api.get(`/scm/scenarios/${s.id}`);
      setDetail(data?.scenario || data);
      setTab('result');
    } catch (e) { toast?.error?.(e?.response?.data?.error || e.message); }
  };

  const bookDowntime = async () => {
    if (!dt.work_centre_id || !dt.start_at || !dt.end_at) { toast?.error?.('Work centre, start and end are required'); return; }
    if (dt.end_at <= dt.start_at) { toast?.error?.('The end must be after the start'); return; }
    try {
      await api.post('/scm/downtime', {
        work_centre_id: Number(dt.work_centre_id),
        start_at: new Date(dt.start_at).toISOString(),
        end_at: new Date(dt.end_at).toISOString(),
        ...(dt.hours_lost !== '' ? { hours_lost: Number(dt.hours_lost) } : {}),
        reason: dt.reason || null,
        probability_pct: Number(dt.probability_pct),
      });
      toast?.success?.('Downtime booked — CRP availability drops for those buckets');
      setDt(EMPTY_DT);
      downtime.refetch();
    } catch (e) { toast?.error?.(e?.response?.data?.error || e.message); }
  };

  const saveDowntime = async () => {
    const d = editDt;
    if (!d.start_at || !d.end_at || d.end_at <= d.start_at) { toast?.error?.('The end must be after the start'); return; }
    try {
      await api.put(`/scm/downtime/${d.id}`, {
        start_at: new Date(d.start_at).toISOString(), end_at: new Date(d.end_at).toISOString(),
        hours_lost: d.hours_lost === '' ? undefined : Number(d.hours_lost),
        probability_pct: Number(d.probability_pct), reason: d.reason || null,
      });
      toast?.success?.('Downtime updated');
      setEditDt(null); downtime.refetch();
    } catch (e) { toast?.error?.(e?.response?.data?.error || e.message); }
  };
  const doCancelDowntime = async () => {
    const d = cancelDt;
    try {
      await api.post(`/scm/downtime/${d.id}/cancel`, { reason: d.cancel_reason || null });
      toast?.success?.('Downtime cancelled — capacity restored');
      setCancelDt(null); downtime.refetch();
    } catch (e) { toast?.error?.(e?.response?.data?.error || e.message); }
  };
  const shownScenarios = rows.filter(s => !sq.trim() || String(s.name || '').toLowerCase().includes(sq.trim().toLowerCase()));
  const adjText = (a = {}) => {
    const parts = [];
    const dp = Number(a.demand_pct ?? (a.demand_multiplier != null ? (Number(a.demand_multiplier) - 1) * 100 : 0)) || 0;
    const cp = Number(a.capacity_pct ?? (a.capacity_multiplier != null ? (Number(a.capacity_multiplier) - 1) * 100 : 0)) || 0;
    const lt = Number(a.lead_time_days ?? a.lead_time_delta_days ?? 0) || 0;
    if (dp) parts.push(`demand ${dp > 0 ? '+' : ''}${Math.round(dp * 10) / 10}%`);
    if (cp) parts.push(`capacity ${cp > 0 ? '+' : ''}${Math.round(cp * 10) / 10}%`);
    if (lt) parts.push(`lead time ${lt > 0 ? '+' : ''}${lt} day(s)`);
    return parts.length ? parts.join(' · ') : 'no adjustments (baseline re-run)';
  };

  const res = detail?.results || {};
  const base = res.baseline || {};
  const scen = res.scenario || {};
  const delta = (a, b) => (a == null || b == null ? null : Number(b) - Number(a));

  return (
    <PageShell dock={
      <PageHero
        icon={GitBranch}
        eyebrow="Production · Planning"
        title="Scenario Planning"
        subtitle="What-if against the real MRP and CRP engines, plus the maintenance downtime that changes capacity"
      />
    }>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 18 }}>
        <KPI label="Scenarios run" value={fmt(rows.length)} />
        <KPI label="Downtime booked" value={fmt(dtRows.length)} tint="#b45309" />
        <KPI label="Work centres" value={fmt((centres.data || []).length)} />
      </div>

      <Tabs value={tab} onChange={setTab} tabs={[
        { key: 'scenarios', label: 'Scenarios', count: rows.length },
        { key: 'downtime',  label: 'Maintenance downtime', count: dtRows.length },
        ...(detail ? [{ key: 'result', label: 'Result' }] : []),
      ]} />

      {tab === 'scenarios' && (
        <>
          <div style={{ ...card, marginBottom: 16 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: INK, marginBottom: 10 }}>Run a scenario</div>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <label style={{ fontSize: 12, color: MUT, flex: '1 1 220px' }}>Name
                <input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })}
                       placeholder="e.g. Demand +30%, supplier slips a week"
                       style={{ ...input, display: 'block', marginTop: 2, width: '100%' }} />
              </label>
              <label style={{ fontSize: 12, color: MUT }}>Demand ±%
                <input type="number" value={form.demand_pct} onChange={e => setForm({ ...form, demand_pct: e.target.value })}
                       style={{ ...input, display: 'block', marginTop: 2, width: 100 }} />
              </label>
              <label style={{ fontSize: 12, color: MUT }}>Lead time ± days
                <input type="number" value={form.lead_time_days} onChange={e => setForm({ ...form, lead_time_days: e.target.value })}
                       style={{ ...input, display: 'block', marginTop: 2, width: 120 }} />
              </label>
              <label style={{ fontSize: 12, color: MUT }}>Capacity ±%
                <input type="number" value={form.capacity_pct} onChange={e => setForm({ ...form, capacity_pct: e.target.value })}
                       style={{ ...input, display: 'block', marginTop: 2, width: 110 }} />
              </label>
              <label style={{ fontSize: 12, color: MUT }}>Horizon (days)
                <input type="number" value={form.horizon_days} onChange={e => setForm({ ...form, horizon_days: e.target.value })}
                       style={{ ...input, display: 'block', marginTop: 2, width: 110 }} />
              </label>
              <button style={{ ...btnP, opacity: running ? 0.6 : 1 }} onClick={run} disabled={running}>
                {running ? 'Running…' : 'Run scenario'}
              </button>
            </div>
            <div style={{ fontSize: 11, color: MUT, marginTop: 8 }}>
              The planner runs a fresh baseline MRP + CRP, applies the changes, runs both engines again, then restores every input exactly. Only one scenario runs at a time.
            </div>
          </div>
          <div style={{ marginBottom: 10 }}>
            <input value={sq} onChange={e => setSq(e.target.value)} placeholder="Search scenarios…" style={{ ...input, minWidth: 240 }} />
          </div>
          <Panel loading={scenarios.loading} error={scenarios.error} empty={!shownScenarios.length}
                 emptyHint={rows.length ? 'No scenario matches.' : 'No scenarios yet.'}>
            <DataTable rows={shownScenarios} columns={[
              { key: 'name', label: 'Scenario' },
              { key: 'adjustments', label: 'Changes', render: s => adjText(s.adjustments || {}) },
              { key: 'created_at', label: 'Run', render: s => fmtDate(s.created_at) },
              { key: 'status', label: 'Status', render: s => <Pill tone={s.status === 'completed' ? 'ok' : 'warn'}>{s.status}</Pill> },
              { key: 'act', label: '', render: s => <button style={btnS} onClick={() => open(s)}>Open</button> },
            ]} />
          </Panel>
        </>
      )}

      {tab === 'downtime' && (
        <>
          <div style={{ ...card, marginBottom: 16 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: INK, marginBottom: 10 }}>Book downtime</div>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <label style={{ fontSize: 12, color: MUT }}>Work centre
                <select value={dt.work_centre_id} onChange={e => setDt({ ...dt, work_centre_id: e.target.value })}
                        style={{ ...input, display: 'block', marginTop: 2, minWidth: 220 }}>
                  <option value="">Select…</option>
                  {(centres.data || []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
              <label style={{ fontSize: 12, color: MUT }}>Starts
                <input type="datetime-local" value={dt.start_at} onChange={e => setDt({ ...dt, start_at: e.target.value })}
                       style={{ ...input, display: 'block', marginTop: 2 }} />
              </label>
              <label style={{ fontSize: 12, color: MUT }}>Ends
                <input type="datetime-local" value={dt.end_at} min={dt.start_at || undefined} onChange={e => setDt({ ...dt, end_at: e.target.value })}
                       style={{ ...input, display: 'block', marginTop: 2 }} />
              </label>
              <label style={{ fontSize: 12, color: MUT }}>Hours lost
                <input type="number" min={0} value={dt.hours_lost} placeholder="auto" onChange={e => setDt({ ...dt, hours_lost: e.target.value })}
                       style={{ ...input, display: 'block', marginTop: 2, width: 100 }} />
                <span style={{ fontSize: 10, color: MUT }}>blank = productive hours in the window</span>
              </label>
              <label style={{ fontSize: 12, color: MUT }}>Likelihood %
                <input type="number" min={1} max={100} value={dt.probability_pct}
                       onChange={e => setDt({ ...dt, probability_pct: e.target.value })}
                       style={{ ...input, display: 'block', marginTop: 2, width: 110 }} />
                <span style={{ fontSize: 10, color: MUT }}>100 = booked; less = predicted risk</span>
              </label>
              <label style={{ fontSize: 12, color: MUT, flex: '1 1 200px' }}>Reason
                <input value={dt.reason} onChange={e => setDt({ ...dt, reason: e.target.value })}
                       style={{ ...input, display: 'block', marginTop: 2, width: '100%' }} />
              </label>
              <button style={btnP} onClick={bookDowntime}>Book</button>
            </div>
          </div>
          <Panel loading={downtime.loading} error={downtime.error} empty={!dtRows.length}
                 emptyHint="No downtime booked. CRP is therefore planning against full capacity — which is right only if nothing is ever serviced.">
            <DataTable rows={dtRows} columns={[
              { key: 'work_centre_name', label: 'Work centre', render: d => d.work_centre_name || d.work_centre_id },
              { key: 'start_at', label: 'Starts', render: d => new Date(d.start_at).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' }) },
              { key: 'end_at', label: 'Ends', render: d => d.end_at ? new Date(d.end_at).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—' },
              { key: 'hours_lost', label: 'Hours', align: 'right', render: d => fmt(d.hours_lost, 1) },
              { key: 'probability_pct', label: 'Likelihood', align: 'right', render: d => pct(d.probability_pct, 0) },
              { key: 'reason', label: 'Reason' },
              { key: 'source', label: 'Source', render: d => <Pill tone="mute">{d.source || d.downtime_type || 'planned'}</Pill> },
              { key: 'act', label: '', render: d => (
                <div style={{ display: 'flex', gap: 6 }}>
                  <button style={btnS} onClick={() => setEditDt({ ...d, start_at: toLocal(d.start_at), end_at: toLocal(d.end_at), hours_lost: d.hours_lost ?? '', probability_pct: d.probability_pct ?? 100 })}>Edit</button>
                  <button style={{ ...btnS, background: '#fee2e2', color: '#991b1b' }} onClick={() => setCancelDt({ ...d, cancel_reason: '' })}>Cancel</button>
                </div>
              ) },
            ]} />
          </Panel>
        </>
      )}

      {editDt && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }} onClick={() => setEditDt(null)}>
          <div role="dialog" aria-label="Edit downtime" onClick={e => e.stopPropagation()} style={{ ...card, width: 460, maxWidth: '100%' }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: INK, marginBottom: 12 }}>Edit downtime — {editDt.work_centre_name}</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <label style={{ fontSize: 12, color: MUT }}>Starts<input type="datetime-local" value={editDt.start_at} onChange={e => setEditDt({ ...editDt, start_at: e.target.value })} style={{ ...input, display: 'block', marginTop: 2, width: '100%' }} /></label>
              <label style={{ fontSize: 12, color: MUT }}>Ends<input type="datetime-local" value={editDt.end_at} onChange={e => setEditDt({ ...editDt, end_at: e.target.value })} style={{ ...input, display: 'block', marginTop: 2, width: '100%' }} /></label>
              <label style={{ fontSize: 12, color: MUT }}>Hours lost<input type="number" min={0} value={editDt.hours_lost} onChange={e => setEditDt({ ...editDt, hours_lost: e.target.value })} style={{ ...input, display: 'block', marginTop: 2, width: '100%' }} /></label>
              <label style={{ fontSize: 12, color: MUT }}>Likelihood %<input type="number" min={0} max={100} value={editDt.probability_pct} onChange={e => setEditDt({ ...editDt, probability_pct: e.target.value })} style={{ ...input, display: 'block', marginTop: 2, width: '100%' }} /></label>
            </div>
            <label style={{ fontSize: 12, color: MUT, display: 'block', marginTop: 10 }}>Reason<input value={editDt.reason || ''} onChange={e => setEditDt({ ...editDt, reason: e.target.value })} style={{ ...input, display: 'block', marginTop: 2, width: '100%' }} /></label>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
              <button style={btnS} onClick={() => setEditDt(null)}>Close</button>
              <button style={btnP} onClick={saveDowntime}>Save</button>
            </div>
          </div>
        </div>
      )}

      {cancelDt && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }} onClick={() => setCancelDt(null)}>
          <div role="dialog" aria-label="Cancel downtime" onClick={e => e.stopPropagation()} style={{ ...card, width: 420, maxWidth: '100%' }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: INK, marginBottom: 8 }}>Cancel this downtime?</div>
            <div style={{ fontSize: 12.5, color: MUT, marginBottom: 10 }}>{cancelDt.work_centre_name} · {fmtDate(cancelDt.start_at)} · {fmt(cancelDt.hours_lost, 1)} h. The capacity comes back in CRP; the booking is kept as cancelled.</div>
            <label style={{ fontSize: 12, color: MUT, display: 'block' }}>Reason<input value={cancelDt.cancel_reason} onChange={e => setCancelDt({ ...cancelDt, cancel_reason: e.target.value })} style={{ ...input, display: 'block', marginTop: 2, width: '100%' }} /></label>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
              <button style={btnS} onClick={() => setCancelDt(null)}>Keep</button>
              <button style={{ ...btnP, background: '#991b1b' }} onClick={doCancelDowntime}>Cancel downtime</button>
            </div>
          </div>
        </div>
      )}

      {tab === 'result' && detail && (
        <>
          <div style={{ ...card, marginBottom: 14 }}>
            <div style={{ fontSize: 14, fontWeight: 800, color: INK }}>{detail.name}</div>
            <div style={{ fontSize: 12, color: MUT, marginTop: 4 }}>
              Changes: {adjText(detail.adjustments || {})}
              {base.run_no || scen.run_no ? ` · baseline run ${base.run_no || '—'} vs scenario run ${scen.run_no || '—'}` : ''}
            </div>
          </div>
          <DataTable
            rows={[
              { k: 'Planned orders', b: base.planned_orders, s: scen.planned_orders },
              { k: '  of which make', b: base.make, s: scen.make },
              { k: '  of which buy', b: base.buy, s: scen.buy },
              { k: 'Purchase value', b: base.purchase_value, s: scen.purchase_value, money: true },
              { k: 'Exceptions', b: base.exceptions, s: scen.exceptions },
              { k: 'Capacity infeasible', b: base.capacity_infeasible, s: scen.capacity_infeasible },
              { k: 'Peak work-centre load', b: base.peak_load_pct, s: scen.peak_load_pct, percent: true },
              { k: 'Overloaded buckets', b: base.overloaded_buckets, s: scen.overloaded_buckets },
            ].filter(r => r.b != null || r.s != null)}
            keyOf={r => r.k}
            empty="This scenario recorded no comparable result."
            columns={[
              { key: 'k', label: 'Measure' },
              { key: 'b', label: 'Baseline', align: 'right',
                render: r => r.money ? inr(r.b) : r.percent ? pct(r.b) : fmt(r.b) },
              { key: 's', label: 'Scenario', align: 'right',
                render: r => r.money ? inr(r.s) : r.percent ? pct(r.s) : fmt(r.s) },
              { key: 'd', label: 'Change', align: 'right', render: r => {
                const d = delta(r.b, r.s);
                if (d === null) return '—';
                const txt = r.money ? inr(Math.abs(d)) : r.percent ? pct(Math.abs(d)) : fmt(Math.abs(d));
                return <Pill tone={d === 0 ? 'mute' : d > 0 ? 'warn' : 'ok'}>{d > 0 ? '+' : d < 0 ? '−' : ''}{txt}</Pill>;
              } },
            ]} />
        </>
      )}
    </PageShell>
  );
}
