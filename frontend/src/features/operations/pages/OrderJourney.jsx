/**
 * Order Journey — one order, top to bottom.
 *
 * Search an order (number, customer, inquiry/IEM number or machine serial) and
 * see every stage it went through: inquiry → quotation → order → production →
 * procurement → stores → quality → dispatch → installation → commissioning →
 * warranty → AMC → service → billing, each marked done / under way / not
 * started, with the gaps in the trail called out and a dated timeline.
 * Data: GET /order-journey/search and /order-journey/:id.
 */
import { useState, useEffect, useRef, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Route, Search, AlertTriangle, CheckCircle2, Circle, Loader, XCircle, EyeOff } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell } from '@/components/pulse-ui';

const fmtD = (d) => {
  if (!d) return '—';
  const x = new Date(d);
  return Number.isNaN(x.getTime()) ? String(d).slice(0, 10)
    : x.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
};
const fmtDT = (d) => {
  if (!d) return '—';
  const x = new Date(d);
  return Number.isNaN(x.getTime()) ? String(d)
    : x.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' });
};
const money = (v) => (v == null || v === '' ? '—'
  : `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);

const STATUS = {
  done:    { label: 'Done',          color: 'var(--color-success)', bg: 'var(--color-success-bg)', Icon: CheckCircle2 },
  active:  { label: 'Under way',     color: 'var(--color-info)',    bg: 'var(--color-info-bg)',    Icon: Loader },
  pending: { label: 'Not started',   color: '#9ca3af',              bg: '#f3f4f6',                 Icon: Circle },
  missing: { label: 'Not linked',    color: 'var(--color-danger)',  bg: 'var(--color-danger-bg)',  Icon: XCircle },
  hidden:  { label: 'No access',     color: '#9ca3af',              bg: '#f3f4f6',                 Icon: EyeOff },
};

// Which detail tables belong to each stage (keys of response.detail).
const SECTIONS = [
  { stage: 'inquiry', title: 'Inquiry & Opportunity', render: (d) => (
    <KeyVals rows={[
      ['Inquiry (IEM)', d.lead ? `${d.lead.iem_no || `#${d.lead.id}`} — ${d.lead.company_name || ''}` : 'Not linked'],
      ['Contact', d.lead?.contact_person], ['Source', d.lead?.lead_source], ['Inquiry date', fmtD(d.lead?.created_at)],
      ['Opportunity', d.opportunity ? `${d.opportunity.opportunity_number || ''} ${d.opportunity.opportunity_name || ''}` : 'Not linked'],
      ['Stage', d.opportunity?.stage],
    ]} />
  ) },
  { stage: 'quotation', title: 'Quotation', render: (d) => (
    <KeyVals rows={[
      ['Quotation', d.quotation?.quotation_number || 'Not linked'], ['Status', d.quotation?.status],
      ['Date', fmtD(d.quotation?.quotation_date || d.quotation?.created_at)],
      ['Value', d.quotation?.total_amount != null ? money(d.quotation.total_amount) : null],
    ]} />
  ) },
  { stage: 'production', title: 'Production', key: 'production', cols: [
    ['Order', 'production_order_no'], ['Product', 'product_name'], ['Status', 'status'],
    ['Planned', (r) => `${r.quantity_planned ?? '—'}`], ['Done', (r) => `${r.quantity_completed ?? 0}`],
    ['Start', (r) => fmtD(r.actual_start_at || r.planned_start_date)], ['End', (r) => fmtD(r.actual_end_at || r.planned_end_date)],
  ] },
  { stage: 'inventory', title: 'Material issued to production', key: 'material_issues', cols: [
    ['Production order', (r, d) => d.production.find(p => p.id === r.production_order_id)?.production_order_no || r.production_order_id],
    ['Lines', 'lines'], ['Cost', (r) => (r.cost != null ? money(r.cost) : '—')], ['First issue', (r) => fmtD(r.first_at)], ['Last issue', (r) => fmtD(r.last_at)],
  ] },
  { stage: 'procurement', title: 'Purchase requisitions', key: 'requisitions', cols: [
    ['Requisition', 'request_number'], ['Status', 'status'], ['Required by', (r) => fmtD(r.required_date)],
    ['For', (r, d) => (r.production_order_id ? (d.production.find(p => p.id === r.production_order_id)?.production_order_no || 'Production order') : 'Sales order')],
  ] },
  { stage: 'procurement', title: 'Purchase orders', key: 'purchase_orders', cols: [
    ['PO', 'po_number'], ['Vendor', 'vendor_name'], ['Status', 'status'], ['Order date', (r) => fmtD(r.order_date)],
    ['Expected', (r) => fmtD(r.expected_delivery_date)], ['Value', (r) => (r.total_amount != null ? money(r.total_amount) : '—')],
  ] },
  { stage: 'procurement', title: 'Goods received', key: 'grns', cols: [
    ['GRN', 'grn_number'], ['PO', (r, d) => d.purchase_orders.find(p => p.id === r.po_id)?.po_number || r.po_id],
    ['Received', (r) => fmtD(r.received_date)], ['Quality', 'quality_status'], ['Status', 'status'],
  ] },
  { stage: 'quality', title: 'Quality — FAT', key: 'fat', cols: [
    ['FAT', (r) => r.fat_number || `#${r.id}`], ['Status', 'status'], ['Date', (r) => fmtD(r.actual_date || r.scheduled_date)], ['Certificate', 'certificate_number'],
  ] },
  { stage: 'quality', title: 'Quality — SAT', key: 'sat', cols: [
    ['SAT', (r) => r.sat_number || `#${r.id}`], ['Status', 'status'], ['Date', (r) => fmtD(r.actual_date || r.scheduled_date)], ['Client signed', (r) => (r.client_signed_off ? 'Yes' : 'No')],
  ] },
  { stage: 'quality', title: 'Non-conformances (NCR)', key: 'ncrs', cols: [
    ['NCR', (r) => r.ncr_number || `#${r.id}`], ['Title', 'title'], ['Severity', 'severity'], ['Status', 'status'], ['Raised', (r) => fmtD(r.created_at)], ['Resolved', (r) => fmtD(r.resolved_at)],
  ] },
  { stage: 'dispatch', title: 'Dispatch & delivery', key: 'shipments', cols: [
    ['Shipment', (r) => r.dispatch_ref || r.tracking_number || `#${r.id}`], ['Courier', 'courier_partner'], ['Status', 'status'],
    ['Dispatched', (r) => fmtD(r.dispatch_date)], ['Expected', (r) => fmtD(r.expected_delivery)], ['Delivered', (r) => fmtD(r.actual_delivery)],
    ['POD', (r) => (r.pod_image_url ? 'Uploaded' : '—')],
  ] },
  { stage: 'installation', title: 'Installation', key: 'installations', cols: [
    ['Request', 'installation_number'], ['Status', 'status'], ['Scheduled', (r) => fmtD(r.scheduled_date)],
    ['Started', (r) => fmtD(r.actual_start_at)], ['Finished', (r) => fmtD(r.actual_end_at)], ['Customer accepted', (r) => (r.customer_accepted ? fmtD(r.customer_accepted_at) : 'No')],
  ] },
  { stage: 'commissioning', title: 'Commissioning', key: 'commissioning', cols: [
    ['Workflow', (r) => r.workflow_number || `#${r.id}`], ['Engineer', 'engineer_name'], ['Status', 'status'],
    ['Scheduled', (r) => fmtD(r.scheduled_date)], ['Completed', (r) => fmtD(r.completed_date)], ['Certificate', 'certificate_number'],
  ] },
  { stage: 'warranty', title: 'Machines installed', key: 'machines', cols: [
    ['Machine', (r) => r.equipment_name || r.equipment_tag || `#${r.id}`], ['Serial', 'serial_number'], ['Model', 'model_number'],
    ['Installed', (r) => fmtD(r.installation_date)], ['Site', 'site_location'], ['Status', 'status'],
    ['Live data', (r) => (r.last_seen_at ? `${r.connection_state || 'seen'} · ${fmtDT(r.last_seen_at)}` : '—')],
  ] },
  { stage: 'warranty', title: 'Warranty', key: 'warranties', cols: [
    ['Warranty', 'warranty_number'], ['Serial', 'serial_number'], ['Starts', (r) => fmtD(r.warranty_start)], ['Ends', (r) => fmtD(r.warranty_end)],
    ['Left', (r) => (r.days_left == null ? '—' : Number(r.days_left) < 0 ? `ended ${-Number(r.days_left)}d ago` : `${r.days_left}d`)],
  ] },
  { stage: 'amc', title: 'AMC contracts', key: 'amc_contracts', cols: [
    ['Contract', 'contract_number'], ['Status', 'status'], ['From', (r) => fmtD(r.start_date)], ['To', (r) => fmtD(r.end_date)],
    ['Billing', 'billing_frequency'], ['Value', (r) => (r.contract_value != null ? money(r.contract_value) : '—')], ['Last invoiced', (r) => fmtD(r.last_invoice_date)],
  ] },
  { stage: 'service', title: 'Service tickets', key: 'tickets', cols: [
    ['Ticket', 'ticket_number'], ['Title', 'title'], ['Priority', 'priority'], ['Status', 'status'],
    ['Opened', (r) => fmtDT(r.created_at)], ['SLA due', (r) => fmtDT(r.sla_due_date)],
    ['Resolved', (r) => fmtDT(r.resolved_at)], ['Closed', (r) => fmtDT(r.closed_at)],
    ['SLA', (r) => {
      const done = ['resolved', 'closed'].includes(String(r.status).toLowerCase());
      if (done) return r.sla_breached ? 'Breached' : 'Met';
      return r.sla_due_date && new Date(r.sla_due_date) < new Date() ? 'Overdue' : 'On track';
    }],
    ['Hours', 'hours_open'],
  ] },
  { stage: 'service', title: 'Field visits', key: 'field_visits', cols: [
    ['Type', (r) => r.visit_type || r.purpose], ['Engineer', 'engineer_name'], ['Date', (r) => fmtD(r.visit_date)], ['Status', 'status'], ['Completed', (r) => fmtDT(r.completed_at)],
  ] },
  { stage: 'finance', title: 'Invoices', key: 'invoices', cols: [
    ['Invoice', 'invoice_number'], ['Date', (r) => fmtD(r.invoice_date)], ['Due', (r) => fmtD(r.due_date)],
    ['Amount', (r) => money(r.total_amount)], ['Received', (r) => money(r.paid_amount)], ['Balance', (r) => money(r.balance)], ['Status', 'status'],
  ] },
  { stage: 'finance', title: 'Vendor bills (for this order’s POs)', key: 'bills', cols: [
    ['Bill', 'bill_number'], ['PO', (r, d) => d.purchase_orders.find(p => p.id === r.po_id)?.po_number || r.po_id],
    ['Date', (r) => fmtD(r.bill_date)], ['Amount', (r) => money(r.total_amount)], ['Balance', (r) => money(r.balance)], ['Status', 'status'],
  ] },
];

function KeyVals({ rows }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '8px 20px' }}>
      {rows.map(([k, v]) => (
        <div key={k}>
          <div style={{ fontSize: 11, color: '#6b7280' }}>{k}</div>
          <div style={{ fontSize: 13, color: '#1f2937' }}>{v || '—'}</div>
        </div>
      ))}
    </div>
  );
}

function Table({ rows, cols, detail }) {
  if (!rows?.length) return <div style={{ fontSize: 13, color: '#9ca3af' }}>None recorded.</div>;
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
        <thead>
          <tr>{cols.map(([h]) => <th key={h} style={{ textAlign: 'left', padding: '6px 8px', fontSize: 11, color: '#6b7280', fontWeight: 600, whiteSpace: 'nowrap' }}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.id ?? i} style={{ borderTop: '1px solid #f3f4f6' }}>
              {cols.map(([h, f]) => (
                <td key={h} style={{ padding: '7px 8px', whiteSpace: 'nowrap' }}>
                  {(typeof f === 'function' ? f(r, detail) : r[f]) ?? '—'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const card = { background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', padding: '16px 20px', marginBottom: 16 };

export default function OrderJourney({ pageParams } = {}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialId = pageParams?.salesOrderId || searchParams.get('so') || null;
  const [term, setTerm] = useState('');
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [orderId, setOrderId] = useState(initialId);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const sectionRefs = useRef({});
  const reqSeq = useRef(0);

  const runSearch = useCallback(async (q) => {
    setSearching(true);
    try {
      const r = await api.get('/order-journey/search', { params: { q } });
      setResults(r.data?.rows || []);
    } catch (e) { setResults([]); setError(e.response?.data?.error || 'Search failed'); }
    finally { setSearching(false); }
  }, []);

  useEffect(() => { runSearch(''); }, [runSearch]);
  useEffect(() => {
    const t = setTimeout(() => runSearch(term.trim()), 300);
    return () => clearTimeout(t);
  }, [term, runSearch]);

  useEffect(() => {
    if (!orderId) { setData(null); return; }
    const seq = ++reqSeq.current;
    setLoading(true); setError(null);
    api.get(`/order-journey/${orderId}`)
      .then(r => { if (seq === reqSeq.current) setData(r.data); })
      .catch(e => { if (seq === reqSeq.current) { setData(null); setError(e.response?.data?.error || 'Could not load the order journey'); } })
      .finally(() => { if (seq === reqSeq.current) setLoading(false); });
  }, [orderId]);

  const pick = (id) => {
    setOrderId(String(id));
    try { const p = new URLSearchParams(searchParams); p.set('so', String(id)); setSearchParams(p, { replace: true }); } catch { /* not routed */ }
  };

  const d = data?.detail;
  const o = data?.order;

  return (
    <PageShell dock={
      <PageHero
        icon={Route}
        eyebrow="Operations"
        title="Order Journey"
        subtitle="Follow one order from inquiry to production, procurement, delivery, commissioning, service and AMC"
      />
    }>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 300px) minmax(0, 1fr)', gap: 16, alignItems: 'start' }} className="oj-grid">
        {/* ── Order picker ─────────────────────────────────────────────── */}
        <div style={{ ...card, padding: 12, position: 'sticky', top: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, border: '1px solid #e5e7eb', borderRadius: 8, padding: '6px 10px', marginBottom: 8 }}>
            <Search size={14} color="#9ca3af" />
            <input value={term} onChange={e => setTerm(e.target.value)} placeholder="Order no., customer, IEM no., serial…"
              style={{ border: 'none', outline: 'none', flex: 1, fontSize: 13, background: 'transparent' }} />
          </div>
          <div className="oj-picker-list" style={{ maxHeight: '65vh', overflowY: 'auto' }}>
            {searching && !results.length && <div style={{ fontSize: 12, color: '#9ca3af', padding: 8 }}>Searching…</div>}
            {!searching && !results.length && <div style={{ fontSize: 12, color: '#9ca3af', padding: 8 }}>No orders found.</div>}
            {results.map(r => (
              <button key={r.id} onClick={() => pick(r.id)}
                style={{ display: 'block', width: '100%', textAlign: 'left', padding: '8px 10px', borderRadius: 8, border: 'none', cursor: 'pointer', marginBottom: 2,
                  background: String(orderId) === String(r.id) ? 'var(--color-primary)' : 'transparent',
                  color: String(orderId) === String(r.id) ? '#fff' : '#1f2937' }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{r.order_number}</div>
                <div style={{ fontSize: 11, opacity: 0.8 }}>{r.customer_name || '—'} · {fmtD(r.order_date || r.created_at)} · {r.order_status}</div>
              </button>
            ))}
          </div>
        </div>

        {/* ── Journey ──────────────────────────────────────────────────── */}
        <div style={{ minWidth: 0 }}>
          {!orderId && <div style={{ ...card, color: '#6b7280', fontSize: 14 }}>Pick an order on the left to see its journey.</div>}
          {error && <div style={{ ...card, color: 'var(--color-danger)', fontSize: 14 }}>{error}</div>}
          {loading && <div style={{ ...card, color: '#6b7280', fontSize: 14 }}>Loading the journey…</div>}

          {data && !loading && (
            <>
              <div style={card}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 24, alignItems: 'baseline' }}>
                  <div>
                    <div style={{ fontSize: 20, fontWeight: 700, color: '#1f2937' }}>{o.order_number}</div>
                    <div style={{ fontSize: 13, color: '#6b7280' }}>{o.customer_name || '—'}</div>
                  </div>
                  <div style={{ flex: 1, minWidth: 240 }}>
                    <KeyVals rows={[
                      ['Order date', fmtD(o.order_date)], ['Delivery due', fmtD(o.delivery_date || o.promised_date)],
                      ['Status', o.order_status], ...(data.access.money ? [['Order value', money(o.total_amount)]] : []),
                      ['Project', d.project ? `${d.project.project_code} — ${d.project.project_name || ''}` : 'Not set up'],
                    ]} />
                  </div>
                </div>
              </div>

              {/* Stage track */}
              <div style={card}>
                <div style={{ fontSize: 14, fontWeight: 700, color: '#1f2937', marginBottom: 10 }}>Stages</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 8 }}>
                  {data.stages.map((s, i) => {
                    const m = STATUS[s.status] || STATUS.pending;
                    const Icon = m.Icon;
                    return (
                      <button key={s.key} onClick={() => sectionRefs.current[s.key]?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                        style={{ textAlign: 'left', border: `1px solid ${m.bg}`, background: m.bg, borderRadius: 10, padding: '10px 12px', cursor: 'pointer' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <Icon size={15} color={m.color} />
                          <span style={{ fontSize: 11, color: '#6b7280' }}>{i + 1}.</span>
                          <span style={{ fontSize: 13, fontWeight: 600, color: '#1f2937' }}>{s.label}</span>
                          <span style={{ marginLeft: 'auto', fontSize: 10, fontWeight: 600, color: m.color }}>{m.label}</span>
                        </div>
                        <div style={{ fontSize: 12, color: '#4b5563', marginTop: 4 }}>{s.summary}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {data.gaps.length > 0 && (
                <div style={{ ...card, background: 'var(--color-warning-bg)', borderColor: 'var(--color-warning-bg)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 14, fontWeight: 700, color: '#92400e', marginBottom: 6 }}>
                    <AlertTriangle size={15} /> Gaps in this order’s trail
                  </div>
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: '#78350f' }}>
                    {data.gaps.map(g => <li key={g} style={{ marginBottom: 2 }}>{g}</li>)}
                  </ul>
                </div>
              )}

              {/* Timeline */}
              <div style={card}>
                <div style={{ fontSize: 14, fontWeight: 700, color: '#1f2937', marginBottom: 10 }}>Timeline</div>
                {!data.timeline.length && <div style={{ fontSize: 13, color: '#9ca3af' }}>No dated events yet.</div>}
                <div style={{ borderLeft: '2px solid #ede9fe', marginLeft: 6 }}>
                  {data.timeline.map((e, i) => (
                    <div key={i} style={{ position: 'relative', padding: '0 0 10px 16px' }}>
                      <span style={{ position: 'absolute', left: -6, top: 4, width: 10, height: 10, borderRadius: '50%', background: 'var(--color-primary)' }} />
                      <div style={{ fontSize: 11, color: '#6b7280' }}>{fmtDT(e.date)} · {data.stages.find(s => s.key === e.stage)?.label || e.stage}</div>
                      <div style={{ fontSize: 13, color: '#1f2937' }}>{e.title}{e.status ? <span style={{ color: '#6b7280' }}> — {e.status}</span> : null}</div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Detail per stage */}
              {SECTIONS.map((sec) => {
                if (sec.key && (d[sec.key] === null || d[sec.key] === undefined)) return null; // no access
                const first = SECTIONS.find(x => x.stage === sec.stage) === sec;
                return (
                  <div key={sec.title} style={card} ref={el => { if (first) sectionRefs.current[sec.stage] = el; }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: '#1f2937', marginBottom: 10 }}>{sec.title}</div>
                    {sec.render ? sec.render(d) : <Table rows={d[sec.key]} cols={sec.cols} detail={d} />}
                  </div>
                );
              })}
            </>
          )}
        </div>
      </div>
      <style>{`@media (max-width: 860px) {
        .oj-grid { grid-template-columns: minmax(0, 1fr) !important; }
        .oj-picker-list { max-height: 30vh !important; }
      }`}</style>
    </PageShell>
  );
}
