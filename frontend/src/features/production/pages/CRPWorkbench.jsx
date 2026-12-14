// frontend/src/features/production/pages/CRPWorkbench.jsx
//
// Capacity Requirements Planning workbench. Drives /crp:
//   run CRP → work-centre × time-bucket load heatmap (available vs required),
//   drill into overloaded cells. Work-centre capacity is edited on the Work
//   Centres tab (one editor, not two).
import { useState, useEffect, useCallback } from 'react';
import { Factory } from 'lucide-react';
import { useToast } from '@/context/ToastContext';
import { fmtDate } from '@/utils/dateFormatter';
import api from '@/services/api/client';
import { PageHero, PageShell } from '@/components/pulse-ui';

const PURPLE = '#6B3FDB', HEAD = '#4c1d95', INK = '#374151', MUT = '#6b7280';
const card = { background: '#fff', border: '1px solid #ede9fe', borderRadius: 12, padding: 16 };
const th = { textAlign: 'left', padding: '8px 10px', fontSize: 11, color: MUT, fontWeight: 700, textTransform: 'uppercase', borderBottom: '2px solid #ede9fe', whiteSpace: 'nowrap' };
const td = { padding: '8px 10px', fontSize: 13, color: INK, borderBottom: '1px solid #f3f0ff', whiteSpace: 'nowrap' };
const btnP = { background: PURPLE, color: '#fff', border: 'none', borderRadius: 8, padding: '8px 16px', cursor: 'pointer', fontWeight: 700, fontSize: 13 };
const btnS = { background: '#ede9fe', color: PURPLE, border: 'none', borderRadius: 8, padding: '6px 12px', cursor: 'pointer', fontWeight: 600, fontSize: 12 };

// load% -> heatmap colour
function loadColor(pct) {
  if (pct <= 0) return { bg: '#f9fafb', fg: '#9ca3af' };
  if (pct <= 70) return { bg: '#dcfce7', fg: '#15803d' };
  if (pct <= 90) return { bg: '#d1fae5', fg: '#047857' };
  if (pct <= 100) return { bg: '#ede9fe', fg: '#6d28d9' };
  if (pct <= 150) return { bg: '#ddd6fe', fg: '#5b21b6' };
  return { bg: '#fecaca', fg: '#b91c1c' };
}

function KPI({ label, value, tint = PURPLE }) {
  return (
    <div style={{ ...card, flex: '1 1 130px', minWidth: 120 }}>
      <div style={{ fontSize: 26, fontWeight: 800, color: tint, lineHeight: 1 }}>{value}</div>
      <div style={{ fontSize: 12, color: MUT, marginTop: 6 }}>{label}</div>
    </div>
  );
}

export default function CRPWorkbench() {
  const toast = useToast();
  const [horizon, setHorizon] = useState(84);
  const [runLimit, setRunLimit] = useState(30);
  const [wcQ, setWcQ] = useState('');
  const [overOnly, setOverOnly] = useState(false);
  const [bucketDays, setBucketDays] = useState(7);
  const [incPlanned, setIncPlanned] = useState(true);
  const [running, setRunning] = useState(false);
  const [run, setRun] = useState(null);
  const [buckets, setBuckets] = useState([]);
  const [load, setLoad] = useState([]);
  const [runs, setRuns] = useState([]);
  const [detail, setDetail] = useState(null);       // clicked cell

  const loadRuns = useCallback(async () => { try { setRuns((await api.get('/crp/runs', { params: { limit: runLimit } })).data || []); } catch { /* */ } }, [runLimit]);

  const hydrate = useCallback((runObj, loadRows) => {
    setRun(runObj);
    setLoad(loadRows);
    const bset = new Map();
    loadRows.forEach(r => { if (!bset.has(r.bucket_index)) bset.set(r.bucket_index, { index: r.bucket_index, start: r.bucket_start, end: r.bucket_end }); });
    setBuckets([...bset.values()].sort((a, b) => a.index - b.index));
  }, []);

  const loadRunDetail = useCallback(async (id) => {
    try { const { data } = await api.get(`/crp/runs/${id}`); hydrate(data.run, data.load || []); }
    catch { toast.error('Failed to load run'); }
  }, [hydrate, toast]);

  useEffect(() => { loadRuns(); }, [loadRuns]);
  // Open on the latest run instead of an empty page.
  useEffect(() => { if (!run && runs.length) loadRunDetail(runs[0].id); }, [runs]); // eslint-disable-line react-hooks/exhaustive-deps

  const runCRP = async () => {
    setRunning(true);
    try {
      const { data } = await api.post('/crp/run', { horizon_days: Number(horizon), bucket_days: Number(bucketDays), include_planned: incPlanned });
      hydrate(data.run, data.load || []); loadRuns();
      toast.success(`CRP done — ${data.summary.overloaded_buckets} overloaded bucket(s), peak ${Number(data.summary.peak_load_pct)}%`);
    } catch (e) { toast.error(e.response?.data?.error || 'CRP run failed'); }
    finally { setRunning(false); }
  };

  // group load rows by work centre for the heatmap
  const wcRows = [];
  const seen = new Map();
  load.forEach(r => {
    if (!seen.has(r.work_centre_id)) { seen.set(r.work_centre_id, { id: r.work_centre_id, name: r.work_centre_name, cells: {} }); wcRows.push(seen.get(r.work_centre_id)); }
    seen.get(r.work_centre_id).cells[r.bucket_index] = r;
  });

  const shownRows = wcRows.filter(wc =>
    (!wcQ || String(wc.name || '').toLowerCase().includes(wcQ.trim().toLowerCase())) &&
    (!overOnly || Object.values(wc.cells).some(c => c.is_overloaded || Number(c.load_pct) > 100)));

  return (
    <PageShell dock={
      <PageHero
        icon={Factory}
        eyebrow="Production"
        title="Capacity Planning (CRP)"
        subtitle="Work-centre load vs available capacity across the planning horizon"
      />
    }>
      <div style={{ marginBottom: 18, display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12 }}>
        <div>


        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <label style={{ fontSize: 12, color: MUT }}>Horizon (days)
            <input type="number" min={1} max={365} value={horizon} onChange={e => setHorizon(e.target.value)} style={{ display: 'block', marginTop: 2, padding: '6px 10px', border: '1px solid #e9e4ff', borderRadius: 7, fontSize: 13, width: 90 }} />
          </label>
          <label style={{ fontSize: 12, color: MUT }}>Bucket (days)
            <select value={bucketDays} onChange={e => setBucketDays(e.target.value)} style={{ display: 'block', marginTop: 2, padding: '6px 10px', border: '1px solid #e9e4ff', borderRadius: 7, fontSize: 13 }}>
              <option value={1}>Daily</option><option value={7}>Weekly</option><option value={14}>Fortnightly</option><option value={30}>Monthly</option>
            </select>
          </label>
          <label style={{ fontSize: 12, color: INK, display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
            <input type="checkbox" checked={incPlanned} onChange={e => setIncPlanned(e.target.checked)} />Include MRP planned
          </label>
          <button onClick={runCRP} disabled={running} style={{ ...btnP, opacity: running ? 0.6 : 1 }}>{running ? 'Running…' : '▶ Run CRP'}</button>
        </div>
      </div>

      {run && (
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
          <KPI label="Work Centres" value={run.work_centre_count} />
          <KPI label="Buckets" value={run.bucket_count} />
          <KPI label="Overloaded Buckets" value={run.overloaded_count} tint={run.overloaded_count ? '#dc2626' : '#16a34a'} />
          <KPI label="Peak Load" value={`${Number(run.peak_load_pct)}%`} tint={Number(run.peak_load_pct) > 100 ? '#dc2626' : '#16a34a'} />
          <KPI label="Total Load" value={`${Number(run.total_required_hrs)}h / ${Number(run.total_available_hrs)}h`} tint="#0369a1" />
          <div style={{ ...card, flex: '1 1 160px', minWidth: 140 }}>
            <div style={{ fontSize: 12, color: MUT }}>Run</div>
            <div style={{ fontWeight: 700, color: HEAD, fontSize: 13 }}>{run.run_no}</div>
            <select aria-label="Run" value={run.id} onChange={e => loadRunDetail(e.target.value)} style={{ marginTop: 6, width: '100%', padding: '5px 8px', border: '1px solid #e9e4ff', borderRadius: 7, fontSize: 12 }}>
              {!runs.some(r => String(r.id) === String(run.id)) && <option value={run.id}>{run.run_no}</option>}
              {runs.map(r => <option key={r.id} value={r.id}>{r.run_no} · {fmtDate(r.created_at)}{Number(r.overloaded_count) ? ` · ${r.overloaded_count} over` : ''}</option>)}
            </select>
            {runs.length >= runLimit && (
              <button onClick={() => setRunLimit(l => Math.min(l + 50, 200))} style={{ marginTop: 4, background: 'none', border: 'none', color: PURPLE, fontSize: 11, cursor: 'pointer', padding: 0 }}>Show older runs</button>
            )}
          </div>
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        <input value={wcQ} onChange={e => setWcQ(e.target.value)} placeholder="Filter work centres…" style={{ padding: '6px 10px', border: '1px solid #e9e4ff', borderRadius: 7, fontSize: 13, minWidth: 200 }} />
        <label style={{ fontSize: 12, color: INK, display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
          <input type="checkbox" checked={overOnly} onChange={e => setOverOnly(e.target.checked)} />Overloaded only
        </label>
        <span style={{ marginLeft: 'auto', fontSize: 12, color: MUT }}>Capacity figures come from Planning → Work Centres.</span>
      </div>

      {/* HEATMAP */}
      {(
        <div style={card}>
          {load.length === 0 ? (
            <div style={{ color: MUT, fontSize: 13 }}>No load data. Run CRP to compute capacity load.</div>
          ) : (
            <>
              <div style={{ display: 'flex', gap: 12, marginBottom: 10, fontSize: 11, color: MUT, flexWrap: 'wrap' }}>
                {[['≤70%', '#dcfce7'], ['71–90%', '#d1fae5'], ['91–100%', '#ede9fe'], ['101–150%', '#ddd6fe'], ['>150%', '#fecaca']].map(([l, c]) => (
                  <span key={l} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><span style={{ width: 12, height: 12, background: c, borderRadius: 3, display: 'inline-block' }} />{l}</span>
                ))}
                <span style={{ marginLeft: 'auto' }}>Cell = load% · click for detail</span>
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table style={{ borderCollapse: 'collapse' }}>
                  <thead><tr>
                    <th style={{ ...th, position: 'sticky', left: 0, background: '#fff' }}>Work Centre</th>
                    {buckets.map(b => <th key={b.index} style={{ ...th, textAlign: 'center' }}>{fmtDate(b.start)}</th>)}
                  </tr></thead>
                  <tbody>
                    {shownRows.length === 0 && <tr><td style={{ ...td, color: MUT }} colSpan={buckets.length + 1}>No work centre matches the filter.</td></tr>}
                    {shownRows.map(wc => (
                      <tr key={wc.id}>
                        <td style={{ ...td, fontWeight: 600, position: 'sticky', left: 0, background: '#fff' }}>{wc.name}</td>
                        {buckets.map(b => {
                          const c = wc.cells[b.index];
                          const pct = c ? Number(c.load_pct) : 0;
                          const col = loadColor(pct);
                          return (
                            <td key={b.index} onClick={() => c && (c.required_hours > 0) && setDetail(c)}
                              title={c ? `${c.required_hours}h / ${c.available_hours}h` : ''}
                              style={{ padding: '6px 8px', textAlign: 'center', background: col.bg, color: col.fg, border: '1px solid #fff', fontSize: 12, fontWeight: 700, cursor: c && c.required_hours > 0 ? 'pointer' : 'default', minWidth: 58 }}>
                              {pct > 0 ? `${pct}%` : '·'}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {detail && (
            <div style={{ marginTop: 14, ...card, background: '#faf8ff' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h3 style={{ margin: 0, color: HEAD, fontSize: 15 }}>{detail.work_centre_name} · {fmtDate(detail.bucket_start)} – {fmtDate(detail.bucket_end)}</h3>
                <button style={btnS} onClick={() => setDetail(null)}>Close</button>
              </div>
              <div style={{ display: 'flex', gap: 18, margin: '8px 0 12px', fontSize: 13, flexWrap: 'wrap' }}>
                <span>Available: <b>{detail.available_hours}h</b></span>
                <span>Firm: <b>{detail.firm_hours}h</b></span>
                <span>Planned: <b>{detail.planned_hours}h</b></span>
                <span>Required: <b style={{ color: detail.is_overloaded ? '#dc2626' : '#16a34a' }}>{detail.required_hours}h ({detail.load_pct}%)</b></span>
              </div>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr>{['Source', 'Reference', 'Operation', 'Hours'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
                <tbody>
                  {(detail.contributors || []).map((c, i) => (
                    <tr key={i}><td style={td}><span style={{ background: c.type === 'firm' ? '#e0f2fe' : '#ede9fe', color: c.type === 'firm' ? '#0369a1' : PURPLE, padding: '2px 8px', borderRadius: 20, fontSize: 11, fontWeight: 700 }}>{c.type}</span></td>
                      <td style={td}>{c.ref}</td><td style={td}>{c.op}</td><td style={{ ...td, fontWeight: 700 }}>{c.hours}h</td></tr>
                  ))}
                  {(!detail.contributors || detail.contributors.length === 0) && <tr><td style={{ ...td, color: MUT }} colSpan={4}>No contributor detail.</td></tr>}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </PageShell>
  );
}

