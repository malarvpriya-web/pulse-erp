// frontend/src/features/quality/pages/SupplierQuality.jsx
//
// Supplier Quality (rebuilt 12 Dec 26) — how each supplier performs, from the
// supplier (source) and incoming inspections: how much of what they sent was
// inspected, how much was rejected (% and PPM), how many lots failed, NCRs and
// audits. Where a supplier has no inspection quantities yet, the GRN lines'
// rejected quantity is used — the same rule the Procurement scorecard uses, so
// the two screens never disagree. The scorecard's saved quality / health score
// is shown alongside.
import { useCallback, useEffect, useState } from 'react';
import { Factory, Download, Users, Percent, Gauge, AlertTriangle, ShieldAlert } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen, SectionTitle } from '@/components/pulse-ui';
import ListFilters, { useListFilters } from '@/features/procurement/components/ListFilters';
import { S, Chip, EmptyRow, RESULT_TONE, STATUS_TONE, SEVERITY_TONE, STAGE_LABEL, fmtD, fmtN, fmtPct, fmtPpm, errText, exportRows } from '../components/qualityKit';

const BASIS = { inspection: 'Inspections', grn: 'GRN lines' };
const healthTone = s => (/approved|good|excellent|preferred/i.test(s || '') ? 'good' : /watch|probation|conditional|review/i.test(s || '') ? 'warn' : s ? 'bad' : 'muted');

export default function SupplierQuality({ embedded = false, pageParams, setPage }) {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [range, setRange] = useState({ from: '', to: '' });
  const [openId, setOpenId] = useState(() => pageParams?.vendor || new URLSearchParams(window.location.search).get('vendor'));

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/quality/supplier-quality', { params: { from: range.from || undefined, to: range.to || undefined } }); setRows(r.data?.data || []); }
    catch (e) { toast.error(errText(e, 'Could not load supplier quality')); }
    finally { setLoading(false); }
  }, [range, toast]);
  useEffect(() => { load(); }, [load]);

  const active = rows.filter(r => r.basis || r.total_ncrs || r.audits);
  const f = useListFilters(active, {
    search: r => [r.vendor_name, r.vendor_code, r.city],
    selects: [
      { key: 'health', label: 'Scorecard', plural: 'states', get: r => r.health_status },
      { key: 'basis', label: 'Measured on', plural: 'bases', get: r => r.basis, labelOf: v => BASIS[v] || v },
      { key: 'critical', label: 'Critical', plural: 'suppliers', get: r => (r.is_critical_supplier ? 'critical' : 'other'), options: [{ value: 'critical', label: 'Critical suppliers' }, { value: 'other', label: 'Other suppliers' }] },
      { key: 'ncr', label: 'NCRs', plural: 'NCR states', get: r => (r.open_ncrs > 0 ? 'open' : 'none open'), options: [{ value: 'open', label: 'Has open NCRs' }, { value: 'none open', label: 'No open NCR' }] },
    ],
  });
  const tot = f.rows.reduce((a, r) => ({ i: a.i + Number(r.inspected_qty || 0), r: a.r + Number(r.rejected_qty || 0), lots: a.lots + Number(r.lots || 0), rej: a.rej + Number(r.lots_rejected || 0) }), { i: 0, r: 0, lots: 0, rej: 0 });

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={Factory} eyebrow="Quality" title="Supplier Quality"
        subtitle="Supplier and incoming inspection results by supplier — rejection %, PPM, lots rejected, NCRs and audits"
        actions={<button className="plh-cta plh-cta--ghost" disabled={!f.rows.length} onClick={() => exportRows('supplier_quality.csv', [
          ['Supplier', 'vendor_name'], ['Measured on', r => BASIS[r.basis] || ''], ['Supplier lots', 'supplier_lots'], ['Incoming lots', 'incoming_lots'],
          ['Inspected qty', 'inspected_qty'], ['Rejected qty', 'rejected_qty'], ['Rejection %', 'rejection_pct'], ['PPM', 'ppm'], ['Inspection ratio %', 'inspection_ratio_pct'],
          ['Lots rejected', 'lots_rejected'], ['Lots', 'lots'], ['NCRs (12 m)', 'total_ncrs'], ['Open NCRs', 'open_ncrs'], ['Audits', 'audits'], ['Last audit', 'last_audit_result'],
          ['Quality score', 'quality_score'], ['Health score', 'health_score'], ['Scorecard', 'health_status'],
        ], f.rows)}><Download size={14} /> Export CSV</button>} />
    )}>
      <StatBand cols={5}>
        <Stat index={0} icon={Users} tone="primary" label="Suppliers measured" value={f.rows.length} sub={`${rows.length} suppliers on file`} />
        <Stat index={1} icon={Percent} tone={tot.i && tot.r * 100 / tot.i > 2 ? 'danger' : 'warning'} label="Rejection" value={tot.i ? fmtPct((tot.r * 100) / tot.i, 2) : '—'} sub={`${fmtN(tot.r)} of ${fmtN(tot.i)} pcs`} />
        <Stat index={2} icon={Gauge} tone="info" label="PPM" value={tot.i ? fmtPpm(Math.round((tot.r * 1e6) / tot.i)) : '—'} sub="all suppliers shown" />
        <Stat index={3} icon={AlertTriangle} tone="danger" label="Lots rejected" value={`${tot.rej} / ${tot.lots}`} sub="supplier + incoming inspections" />
        <Stat index={4} icon={ShieldAlert} tone="danger" label="Open supplier NCRs" value={f.rows.reduce((a, r) => a + Number(r.open_ncrs || 0), 0)} />
      </StatBand>
      <div style={S.bar}>
        <span style={S.muted}>Inspections from</span><input type="date" style={{ ...S.inp, width: 150 }} value={range.from} onChange={e => setRange(p => ({ ...p, from: e.target.value }))} />
        <span style={S.muted}>to</span><input type="date" style={{ ...S.inp, width: 150 }} value={range.to} onChange={e => setRange(p => ({ ...p, to: e.target.value }))} />
        {(range.from || range.to) ? <button className="pulse-btn-secondary" onClick={() => setRange({ from: '', to: '' })}>Last 12 months</button> : <span style={S.muted}>(blank = last 12 months)</span>}
      </div>
      <ListFilters f={f} placeholder="Search supplier…" />
      <div style={S.card}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['Supplier', 'Lots (sup. / inc.)', 'Inspected', 'Rejected', 'Rejection %', 'PPM', 'Insp. ratio', 'Lots rejected', 'NCRs open / 12 m', 'Last audit', 'Quality score', 'Scorecard'].map((h, i) => <th key={h} style={{ ...S.th, ...(i && i < 9 ? S.num : null) }}>{h}</th>)}</tr></thead>
          <tbody>
            {(loading || !f.rows.length) && <EmptyRow cols={12} loading={loading} any={active.length > 0} none="No supplier has inspections, GRNs, NCRs or audits in this period." />}
            {!loading && f.rows.map(r => (
              <tr key={r.vendor_id} {...rowOpen(() => setOpenId(r.vendor_id))}>
                <td style={{ ...S.td, fontWeight: 600 }}>{r.vendor_name}{r.is_critical_supplier ? <span style={{ marginLeft: 6, fontSize: 11, color: '#b91c1c' }}>critical</span> : null}<div style={S.muted}>measured on {BASIS[r.basis] || '—'}</div></td>
                <td style={{ ...S.td, ...S.num }}>{r.supplier_lots ?? 0} / {r.incoming_lots ?? 0}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtN(r.inspected_qty)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtN(r.rejected_qty)}</td>
                <td style={{ ...S.td, ...S.num, fontWeight: 600, color: r.rejection_pct > 2 ? '#b91c1c' : undefined }}>{fmtPct(r.rejection_pct, 2)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtPpm(r.ppm)}</td>
                <td style={{ ...S.td, ...S.num }}>{fmtPct(r.inspection_ratio_pct)}</td>
                <td style={{ ...S.td, ...S.num }}>{r.lots ? `${r.lots_rejected} / ${r.lots}` : '—'}</td>
                <td style={{ ...S.td, ...S.num, color: r.open_ncrs ? '#b91c1c' : undefined }}>{r.open_ncrs ?? 0} / {r.total_ncrs ?? 0}</td>
                <td style={S.td}>{r.last_audit_result ? <><Chip value={r.last_audit_result} map={RESULT_TONE} /><div style={S.muted}>{fmtD(r.last_audit_date)}</div></> : '—'}</td>
                <td style={S.td}>{r.quality_score != null ? Number(r.quality_score).toFixed(0) : '—'}</td>
                <td style={S.td}>{r.health_status ? <Chip value={r.health_status} tone={healthTone(r.health_status)} label={`${r.health_status}${r.health_score != null ? ` · ${Number(r.health_score).toFixed(0)}` : ''}`} /> : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p style={{ ...S.muted, marginTop: 8 }}>Rejection % and PPM = pieces rejected ÷ pieces inspected. Inspection ratio = pieces inspected ÷ pieces in the lots. Quality score and scorecard come from Procurement → Vendor Center (recalculated nightly and after each supplier / incoming inspection).</p>

      {openId && <SupplierDialog id={openId} setPage={setPage} onClose={() => setOpenId(null)} />}
    </PageShell>
  );
}

function Fig({ label, f }) {
  return (
    <div style={{ border: '1px solid #ececf3', borderRadius: 10, padding: 12 }}>
      <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>{label}</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6, fontSize: 12.5 }}>
        <div><div style={S.muted}>Lots</div>{f?.lots ? `${f.lots} (${f.lots_rejected ?? 0} rejected)` : '—'}</div>
        <div><div style={S.muted}>Inspected / rejected</div>{fmtN(f?.inspected_qty)} / {fmtN(f?.rejected_qty)}</div>
        <div><div style={S.muted}>Inspection ratio</div>{fmtPct(f?.inspection_ratio_pct)}</div>
        <div><div style={S.muted}>Rejection</div><b>{fmtPct(f?.rejection_pct, 2)}</b></div>
        <div><div style={S.muted}>PPM</div>{fmtPpm(f?.ppm)}</div>
        <div><div style={S.muted}>Lots accepted</div>{fmtPct(f?.lot_acceptance_pct)}</div>
      </div>
    </div>
  );
}

function SupplierDialog({ id, setPage, onClose }) {
  const toast = useToast();
  const [d, setD] = useState(null);
  useEffect(() => {
    api.get(`/quality/supplier-quality/${id}`).then(r => setD(r.data?.data)).catch(e => { toast.error(errText(e, 'Could not open the supplier')); onClose(); });
  }, [id, toast, onClose]);
  if (!d) return null;
  const v = d.vendor;
  const go = (page, params) => { onClose(); setPage?.(page, params); };
  const mini = (cols, rows, render, none) => (
    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
      <thead><tr>{cols.map(h => <th key={h} style={S.th}>{h}</th>)}</tr></thead>
      <tbody>{rows.length ? rows.map(render) : <EmptyRow cols={cols.length} none={none} />}</tbody>
    </table>
  );
  return (
    <RecordDialog width={980} title={v.vendor_name} subtitle={[v.vendor_code, v.category, v.city].filter(Boolean).join(' · ')}
      badge={v.health_status || null} onClose={onClose}
      fields={[['Quality score', v.quality_score != null ? Number(v.quality_score).toFixed(0) : '—'], ['Delivery score', v.delivery_score != null ? Number(v.delivery_score).toFixed(0) : '—'],
        ['Health score', v.health_score != null ? Number(v.health_score).toFixed(0) : '—'], ['On-time %', v.on_time_pct != null ? fmtPct(v.on_time_pct) : '—'],
        ['Measured on', BASIS[d.combined?.basis] || '—'], ['Contact', [v.email, v.phone].filter(Boolean).join(' · ') || '—']]}
      actions={<button className="pulse-btn-secondary" onClick={() => go('VendorCenter', { vendor: v.id })}>Open in Vendor Center</button>}>
      <SectionTitle>Last 12 months</SectionTitle>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
        <Fig label="Supplier + incoming" f={d.combined} />
        <Fig label={STAGE_LABEL.SUPPLIER} f={d.stages?.SUPPLIER} />
        <Fig label={STAGE_LABEL.IQC} f={d.stages?.IQC} />
      </div>
      <SectionTitle>Trend by month</SectionTitle>
      {mini(['Month', 'Lots', 'Lots rejected', 'Inspected', 'Rejected', 'Rejection %', 'PPM'], d.trend || [], t => (
        <tr key={t.month}><td style={S.td}>{t.month}</td><td style={S.td}>{t.lots}</td><td style={S.td}>{t.lots_rejected}</td><td style={S.td}>{fmtN(t.inspected_qty)}</td><td style={S.td}>{fmtN(t.rejected_qty)}</td><td style={S.td}>{fmtPct(t.rejection_pct, 2)}</td><td style={S.td}>{fmtPpm(t.ppm)}</td></tr>
      ), 'No decided inspections in the last 12 months.')}
      <SectionTitle>Inspections</SectionTitle>
      {mini(['Inspection', 'Stage', 'Item', 'GRN', 'Lot', 'Sample', 'Rejected', 'Result', 'Date'], d.inspections || [], i => (
        <tr key={i.id} {...rowOpen(() => go('InspectionCenter', { stage: i.stage }))}><td style={S.td}>{i.inspection_no}</td><td style={S.td}>{STAGE_LABEL[i.stage]}</td><td style={S.td}>{i.item_name || '—'}</td><td style={S.td}>{i.grn_number || '—'}</td>
          <td style={S.td}>{fmtN(i.lot_qty, 3)}</td><td style={S.td}>{fmtN(i.sample_qty, 3)}</td><td style={S.td}>{fmtN(i.rejected_qty, 3)}</td><td style={S.td}><Chip value={i.overall_result || i.status} map={{ ...RESULT_TONE, ...STATUS_TONE }} /></td><td style={S.td}>{fmtD(i.completed_at || i.inspected_at)}</td></tr>
      ), 'No inspections for this supplier.')}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
        <div>
          <SectionTitle>NCRs</SectionTitle>
          {mini(['NCR', 'Title', 'Severity', 'Status'], d.ncrs || [], n => (
            <tr key={n.id} {...rowOpen(() => go('NCRManagement', { ncr: n.id }))}><td style={S.td}>{n.ncr_number}</td><td style={S.td}>{n.title}</td><td style={S.td}><Chip value={n.severity} map={SEVERITY_TONE} /></td><td style={S.td}><Chip value={n.status} map={STATUS_TONE} /></td></tr>
          ), 'No NCRs.')}
        </div>
        <div>
          <SectionTitle>CAPAs</SectionTitle>
          {mini(['CAPA', 'Action', 'Due', 'Status'], d.capas || [], c => (
            <tr key={c.id} {...rowOpen(() => go('CAPAManagement', { capa: c.id }))}><td style={S.td}>{c.capa_number || c.id}</td><td style={S.td}>{c.description}</td><td style={S.td}>{fmtD(c.due_date)}</td><td style={S.td}><Chip value={c.status} map={STATUS_TONE} /></td></tr>
          ), 'No CAPAs.')}
        </div>
        <div>
          <SectionTitle>Audits</SectionTitle>
          {mini(['Audit', 'Title', 'Result', 'Date'], d.audits || [], a => (
            <tr key={a.id} {...rowOpen(() => go('QualityAudits'))}><td style={S.td}>{a.audit_no}</td><td style={S.td}>{a.title}</td><td style={S.td}><Chip value={a.result || a.status} map={{ ...RESULT_TONE, ...STATUS_TONE }} /></td><td style={S.td}>{fmtD(a.actual_date || a.planned_date)}</td></tr>
          ), 'No audits.')}
        </div>
        <div>
          <SectionTitle>Recent receipts (GRN)</SectionTitle>
          {mini(['GRN', 'Received', 'Qty', 'Rejected', 'Quality'], d.grns || [], g => (
            <tr key={g.id}><td style={S.td}>{g.grn_number}</td><td style={S.td}>{fmtD(g.received_date)}</td><td style={S.td}>{fmtN(g.received_qty)}</td><td style={S.td}>{fmtN(g.rejected_qty)}</td><td style={S.td}><Chip value={g.quality_status} map={{ passed: 'good', failed: 'bad', pending: 'warn', not_required: 'muted' }} /></td></tr>
          ), 'No receipts.')}
        </div>
      </div>
    </RecordDialog>
  );
}
