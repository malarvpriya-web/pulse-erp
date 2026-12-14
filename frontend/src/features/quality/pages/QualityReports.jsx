// frontend/src/features/quality/pages/QualityReports.jsx
//
// Quality Reports (rebuilt 12 Dec 26): inspection results by stage with
// quantities (lots, inspected, rejected, rejection %, PPM, inspection ratio),
// supplier ranking, NCR trend and CAPA performance for a chosen period.
// The old page read field names the API never sent (count, type) and its CSV
// links had no login (401).
import { useCallback, useEffect, useState } from 'react';
import { BarChart3, Download, Layers, Percent, Gauge, AlertTriangle, Wrench } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { PageHero, PageShell, StatBand, Stat, SectionTitle } from '@/components/pulse-ui';
import { S, EmptyRow, fmtN, fmtPct, fmtPpm, errText, downloadCsv, exportRows } from '../components/qualityKit';

function Bars({ data, label, series, height = 150 }) {
  if (!data?.length) return <div style={{ ...S.muted, padding: 16 }}>No data in this period.</div>;
  const max = Math.max(1, ...data.map(d => series.reduce((a, s) => a + Number(d[s.key] || 0), 0)));
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, height, padding: '8px 0' }}>
        {data.map((d, i) => {
          const total = series.reduce((a, s) => a + Number(d[s.key] || 0), 0);
          return (
            <div key={i} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }} title={`${d[label]}: ${series.map(s => `${s.label} ${d[s.key] || 0}`).join(', ')}`}>
              <span style={{ fontSize: 10, fontWeight: 700 }}>{total}</span>
              <div style={{ width: '100%', display: 'flex', flexDirection: 'column-reverse', height: Math.max((total / max) * (height - 40), 2) }}>
                {series.map(s => <div key={s.key} style={{ flex: Number(d[s.key] || 0), background: s.color, minHeight: d[s.key] ? 2 : 0 }} />)}
              </div>
              <span style={{ fontSize: 10, color: '#6b7280', whiteSpace: 'nowrap' }}>{d[label]}</span>
            </div>
          );
        })}
      </div>
      <div style={{ display: 'flex', gap: 12, ...S.muted }}>{series.map(s => <span key={s.key}><span style={{ display: 'inline-block', width: 10, height: 10, background: s.color, borderRadius: 2, marginRight: 4 }} />{s.label}</span>)}</div>
    </div>
  );
}

export default function QualityReports({ embedded = false }) {
  const toast = useToast();
  const [range, setRange] = useState({ from: '', to: '' });
  const [stages, setStages] = useState([]);
  const [trend, setTrend] = useState([]);
  const [capa, setCapa] = useState({});
  const [suppliers, setSuppliers] = useState([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    const params = { from: range.from || undefined, to: range.to || undefined };
    const [s, t, c, sq] = await Promise.allSettled([
      api.get('/quality/reports/inspection-summary', { params }),
      api.get('/quality/reports/ncr-trend', { params }),
      api.get('/quality/reports/capa-summary', { params }),
      api.get('/quality/supplier-quality', { params }),
    ]);
    if (s.status === 'fulfilled') setStages(s.value.data?.data || []); else toast.error(errText(s.reason, 'Could not load inspection summary'));
    if (t.status === 'fulfilled') setTrend(t.value.data?.data || []);
    if (c.status === 'fulfilled') setCapa(c.value.data?.data || {});
    if (sq.status === 'fulfilled') setSuppliers((sq.value.data?.data || []).filter(r => Number(r.inspected_qty) > 0).sort((a, b) => (b.rejection_pct ?? 0) - (a.rejection_pct ?? 0)));
    setLoading(false);
  }, [range, toast]);
  useEffect(() => { load(); }, [load]);

  const tot = stages.reduce((a, r) => ({ lots: a.lots + r.total, failed: a.failed + r.failed, i: a.i + Number(r.inspected_qty || 0), rej: a.rej + Number(r.rejected_qty || 0), lotq: a.lotq + Number(r.lot_qty || 0) }), { lots: 0, failed: 0, i: 0, rej: 0, lotq: 0 });
  const csv = (path, name) => downloadCsv(path, name, { from: range.from || undefined, to: range.to || undefined }).catch(e => toast.error(errText(e, 'Export failed')));

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={BarChart3} eyebrow="Quality" title="Quality Reports" subtitle="Inspection quantities by stage, supplier ranking, NCR trend and CAPA performance"
        actions={(
          <>
            <button className="plh-cta plh-cta--ghost" onClick={() => csv('/quality/ncr', 'ncr_report.csv')}><Download size={14} /> NCR CSV</button>
            <button className="plh-cta plh-cta--ghost" onClick={() => csv('/quality/capa', 'capa_report.csv')}><Download size={14} /> CAPA CSV</button>
          </>
        )} />
    )}>
      <div style={S.bar}>
        <span style={S.muted}>Period from</span><input type="date" style={{ ...S.inp, width: 150 }} value={range.from} onChange={e => setRange(p => ({ ...p, from: e.target.value }))} />
        <span style={S.muted}>to</span><input type="date" style={{ ...S.inp, width: 150 }} value={range.to} onChange={e => setRange(p => ({ ...p, to: e.target.value }))} />
        {(range.from || range.to) ? <button className="pulse-btn-secondary" onClick={() => setRange({ from: '', to: '' })}>Clear</button> : <span style={S.muted}>(blank = all inspections; NCR trend = last 12 months; suppliers = last 12 months)</span>}
      </div>
      <StatBand cols={5}>
        <Stat index={0} icon={Layers} tone="primary" label="Lots decided" value={fmtN(tot.lots)} sub={`${fmtN(tot.lotq)} pcs in those lots`} />
        <Stat index={1} icon={Percent} tone="info" label="Inspection ratio" value={tot.lotq ? fmtPct((tot.i * 100) / tot.lotq) : '—'} sub={`${fmtN(tot.i)} pcs inspected`} />
        <Stat index={2} icon={AlertTriangle} tone="danger" label="Rejection" value={tot.i ? fmtPct((tot.rej * 100) / tot.i, 2) : '—'} sub={`${fmtN(tot.rej)} pcs · ${tot.failed} lots rejected`} />
        <Stat index={3} icon={Gauge} tone="info" label="PPM" value={tot.i ? fmtPpm(Math.round((tot.rej * 1e6) / tot.i)) : '—'} />
        <Stat index={4} icon={Wrench} tone="warning" label="CAPA on time" value={capa.on_time_pct != null ? `${capa.on_time_pct}%` : '—'} sub={`${capa.done ?? 0} of ${capa.total ?? 0} done · ${capa.overdue ?? 0} overdue${capa.avg_effectiveness ? ` · effectiveness ${capa.avg_effectiveness}/5` : ''}`} />
      </StatBand>

      <SectionTitle>Inspections by stage</SectionTitle>
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Stage', 'Lots', 'Accepted', 'With deviation', 'Rejected', 'Lot qty', 'Inspected', 'Rejected qty', 'Inspection ratio', 'Rejection %', 'PPM', 'Lot pass rate'].map((h, i) => <th key={h} style={{ ...S.th, ...(i ? S.num : null) }}>{h}</th>)}</tr></thead>
          <tbody>
            {loading && <EmptyRow cols={12} loading />}
            {!loading && stages.map(r => (
              <tr key={r.stage}>
                <td style={{ ...S.td, fontWeight: 600 }}>{r.label}</td>
                {[r.total, r.passed, r.conditional, r.failed].map((v, i) => <td key={i} style={{ ...S.td, ...S.num }}>{fmtN(v)}</td>)}
                <td style={{ ...S.td, ...S.num }}>{fmtN(r.lot_qty)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtN(r.inspected_qty)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtN(r.rejected_qty)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtPct(r.inspection_ratio_pct)}</td>
                <td style={{ ...S.td, ...S.num, fontWeight: 600, color: r.rejection_pct > 2 ? '#b91c1c' : undefined }}>{fmtPct(r.rejection_pct, 2)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtPpm(r.ppm)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtPct(r.pass_rate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 16 }}>
        <div style={{ ...S.card, padding: 14 }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>NCRs raised by month</div>
          <Bars data={trend.map(t => ({ ...t, month: t.month.slice(2) }))} label="month" series={[
            { key: 'critical', label: 'Critical', color: '#dc2626' }, { key: 'major', label: 'Major', color: '#f59e0b' }, { key: 'minor', label: 'Minor', color: '#6B3FDB' },
          ]} />
          <div style={{ ...S.muted, marginTop: 6 }}>{trend.reduce((a, t) => a + t.total, 0)} raised · {trend.reduce((a, t) => a + t.closed, 0)} closed · {trend.reduce((a, t) => a + t.supplier, 0)} against suppliers</div>
        </div>
        <div style={{ ...S.card, padding: 14 }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>Lots by stage and result</div>
          <Bars data={stages.map(s => ({ ...s, name: s.stage }))} label="name" series={[
            { key: 'passed', label: 'Accepted', color: '#16a34a' }, { key: 'conditional', label: 'With deviation', color: '#f59e0b' }, { key: 'failed', label: 'Rejected', color: '#dc2626' },
          ]} />
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', marginTop: 16 }}>
        <SectionTitle>Suppliers ranked by rejection</SectionTitle>
        <div style={{ flex: 1 }} />
        <button className="pulse-btn-secondary" disabled={!suppliers.length} onClick={() => exportRows('supplier_rejection_ranking.csv', [
          ['Supplier', 'vendor_name'], ['Lots', 'lots'], ['Lots rejected', 'lots_rejected'], ['Inspected', 'inspected_qty'], ['Rejected', 'rejected_qty'],
          ['Rejection %', 'rejection_pct'], ['PPM', 'ppm'], ['Measured on', 'basis'], ['Open NCRs', 'open_ncrs'], ['Quality score', 'quality_score'],
        ], suppliers)}><Download size={13} /> CSV</button>
      </div>
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['#', 'Supplier', 'Lots', 'Lots rejected', 'Inspected', 'Rejected', 'Rejection %', 'PPM', 'Open NCRs', 'Quality score'].map((h, i) => <th key={h} style={{ ...S.th, ...(i > 1 ? S.num : null) }}>{h}</th>)}</tr></thead>
          <tbody>
            {!loading && !suppliers.length && <EmptyRow cols={10} none="No supplier quantities in this period." />}
            {suppliers.map((r, i) => (
              <tr key={r.vendor_id}>
                <td style={S.td}>{i + 1}</td>
                <td style={{ ...S.td, fontWeight: 600 }}>{r.vendor_name}<div style={S.muted}>{r.basis === 'grn' ? 'from GRN lines' : 'from inspections'}</div></td>
                <td style={{ ...S.td, ...S.num }}>{fmtN(r.lots)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtN(r.lots_rejected)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtN(r.inspected_qty)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtN(r.rejected_qty)}</td>
                <td style={{ ...S.td, ...S.num, fontWeight: 600, color: r.rejection_pct > 2 ? '#b91c1c' : undefined }}>{fmtPct(r.rejection_pct, 2)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtPpm(r.ppm)}</td>
                <td style={{ ...S.td, ...S.num }}>{r.open_ncrs ?? 0}</td>
                <td style={{ ...S.td, ...S.num }}>{r.quality_score != null ? Number(r.quality_score).toFixed(0) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </PageShell>
  );
}
