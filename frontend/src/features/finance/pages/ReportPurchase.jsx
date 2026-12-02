import { useState, useEffect, useRef, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Download, RefreshCw, BarChart3, List, FileText, TrendingUp, AlertCircle, Users, X, Search, Package } from 'lucide-react';
import api from '@/services/api/client';
import { useFY } from '@/context/FYContext';
import { fmt, fmtFull } from '../financeUtils';
import { fmtDate, statusStyle, statusLabel, errText, downloadCsv } from '../components/payables/payablesUtils';

/**
 * Payables › Purchase Report (2 Dec 26).
 *
 * Fixed: with no status chosen it counted drafts and REJECTED bills (and
 * soft-deleted ones) as purchases; a server error showed "no purchases
 * recorded"; the date range ignored the Financial Year selector; the supplier
 * view grouped by name (two suppliers with one name merged); no search, no
 * PO column, no GST split; its own hero inside the hub. Default now = booked
 * purchases (approved / paid); "All statuses" shows everything not cancelled.
 */

const S = {
  kpiGrid:    { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12, marginBottom: 16 },
  kpiCard:    { background: '#fff', borderRadius: 12, padding: 16, border: '1px solid #eef0f4', display: 'flex', gap: 12, alignItems: 'center' },
  kpiIcon:    { width: 40, height: 40, borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  filterCard: { background: '#fff', borderRadius: 12, padding: '14px 16px', border: '1px solid #eef0f4', marginBottom: 16, display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end' },
  label:      { display: 'block', fontSize: 11, fontWeight: 600, color: '#6b7280', marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' },
  input:      { padding: '7px 10px', borderRadius: 7, border: '1px solid #e5e7eb', fontSize: 13, color: '#374151', background: '#fff' },
  btn:        { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 14px', borderRadius: 7, border: '1px solid #e5e7eb', background: '#fff', fontSize: 13, cursor: 'pointer', color: '#374151' },
  btnPrimary: { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 14px', borderRadius: 7, background: 'var(--color-primary, #6B3FDB)', color: '#fff', border: 'none', fontSize: 13, fontWeight: 600, cursor: 'pointer' },
  tableWrap:  { background: '#fff', borderRadius: 12, border: '1px solid #eef0f4', overflow: 'hidden' },
  table:      { width: '100%', borderCollapse: 'collapse', fontSize: 13 },
  th:         { padding: '10px 12px', textAlign: 'left', fontWeight: 600, color: '#374151', borderBottom: '1px solid #e5e7eb', whiteSpace: 'nowrap', fontSize: 12, background: '#f9fafb' },
  td:         { padding: '9px 12px', borderBottom: '1px solid #f3f4f6' },
  foot:       { padding: '10px 12px', fontWeight: 700, borderTop: '2px solid #e5e7eb', background: '#f9fafb' },
};
const R = { textAlign: 'right', fontVariantNumeric: 'tabular-nums' };

function bySupplier(rows) {
  const map = new Map();
  for (const r of rows) {
    const key = r.supplier_id || `name:${r.supplier_name || '—'}`;
    if (!map.has(key)) map.set(key, { supplier: r.supplier_name || 'Supplier not set', gstin: r.supplier_gstin, bills: 0, taxable: 0, gst: 0, total: 0, outstanding: 0, nonPo: 0, last: null });
    const s = map.get(key);
    s.bills++; s.taxable += +r.taxable_amount || 0; s.gst += +r.gst_amount || 0; s.total += +r.total_amount || 0;
    if (['approved', 'part_paid', 'overdue'].includes(r.display_status)) s.outstanding += +r.balance || 0;
    if (!r.po_id) s.nonPo += +r.total_amount || 0;
    if (r.bill_date && (!s.last || r.bill_date > s.last)) s.last = r.bill_date;
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}

export default function ReportPurchase() {
  const { fyParams } = useFY();
  const [, setSp] = useSearchParams();
  const [rows, setRows] = useState([]);
  const [summary, setSummary] = useState(null);
  const [suppliers, setSuppliers] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [dateFrom, setDateFrom] = useState(fyParams.fyStart);
  const [dateTo, setDateTo] = useState(fyParams.fyEnd);
  const [supplierId, setSupplierId] = useState('');
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [view, setView] = useState('transaction');
  const abortRef = useRef(null);

  useEffect(() => { setDateFrom(fyParams.fyStart); setDateTo(fyParams.fyEnd); }, [fyParams.fyStart, fyParams.fyEnd]);

  // A superseded request must not clear `loading` for its replacement.
  const load = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const stale = () => ctrl.signal.aborted || abortRef.current !== ctrl;
    setLoading(true); setError(null);
    try {
      const params = { date_from: dateFrom || undefined, date_to: dateTo || undefined, supplier_id: supplierId || undefined, status: status || undefined, q: q.trim() || undefined };
      const r = await api.get('/finance/report-purchase', { params, signal: ctrl.signal });
      if (stale()) return;
      setRows(r.data?.rows || []);
      setSummary(r.data?.summary || null);
    } catch (e) {
      if (stale() || e?.name === 'CanceledError' || e?.code === 'ERR_CANCELED') return;
      setRows([]); setSummary(null); setError(errText(e, 'Could not load the purchase report.'));
    } finally { if (!stale()) setLoading(false); }
  }, [dateFrom, dateTo, supplierId, status, q]);

  useEffect(() => { const t = setTimeout(load, q ? 300 : 0); return () => clearTimeout(t); }, [load, q]);
  useEffect(() => {
    api.get('/finance/parties', { params: { party_type: 'Supplier' } }).then(r => setSuppliers(Array.isArray(r.data) ? r.data : [])).catch(() => {});
  }, []);

  const reset = () => { setDateFrom(fyParams.fyStart); setDateTo(fyParams.fyEnd); setSupplierId(''); setStatus(''); setQ(''); };
  const filtersOn = supplierId || status || q || dateFrom !== fyParams.fyStart || dateTo !== fyParams.fyEnd;
  const tot = rows.reduce((t, r) => ({ taxable: t.taxable + (+r.taxable_amount || 0), gst: t.gst + (+r.gst_amount || 0), tds: t.tds + (+r.tds_amount || 0), total: t.total + (+r.total_amount || 0), balance: t.balance + (['approved', 'part_paid', 'overdue'].includes(r.display_status) ? +r.balance || 0 : 0) }), { taxable: 0, gst: 0, tds: 0, total: 0, balance: 0 });
  const supRows = bySupplier(rows);
  const openBill = (id) => { const sp = new URLSearchParams(); sp.set('tab', 'bills'); sp.set('bill', String(id)); setSp(sp); };

  const exportCsv = () => {
    const name = `purchase_report_${dateFrom || 'all'}_to_${dateTo || 'all'}${view === 'supplier' ? '_by_supplier' : ''}.csv`;
    if (view === 'supplier') {
      downloadCsv(name, [['Supplier', 'GSTIN', 'Bills', 'Taxable', 'GST', 'Total', 'Non-PO spend', 'Outstanding', 'Last bill'],
        ...supRows.map(s => [s.supplier, s.gstin, s.bills, s.taxable.toFixed(2), s.gst.toFixed(2), s.total.toFixed(2), s.nonPo.toFixed(2), s.outstanding.toFixed(2), fmtDate(s.last)])]);
    } else {
      downloadCsv(name, [['Bill #', 'Bill date', 'Supplier', 'GSTIN', 'PO', 'Taxable', 'CGST', 'SGST', 'IGST', 'TDS', 'Total', 'Paid', 'Balance', 'Status', 'Due date'],
        ...rows.map(r => [r.bill_number, fmtDate(r.bill_date), r.supplier_name, r.supplier_gstin, r.po_number, (+r.taxable_amount).toFixed(2), (+r.cgst).toFixed(2), (+r.sgst).toFixed(2), (+r.igst).toFixed(2), (+r.tds_amount).toFixed(2), (+r.total_amount).toFixed(2), (+r.paid_amount).toFixed(2), (+r.balance).toFixed(2), statusLabel(r.display_status), fmtDate(r.due_date)])]);
    }
  };

  const nonPoPct = summary && +summary.total_purchase_value > 0 ? Math.round((+summary.non_po_value / +summary.total_purchase_value) * 100) : 0;
  const kpis = [
    { label: 'Purchases', icon: TrendingUp, value: fmt(summary?.total_purchase_value), sub: `${summary?.total_bills ?? 0} bills · ${summary?.unique_suppliers ?? 0} suppliers`, color: '#6B3FDB', bg: '#ede9fe' },
    { label: 'Input GST', icon: FileText, value: fmt(summary?.total_gst_paid), sub: `on taxable ${fmt(summary?.total_taxable)}`, color: '#0f766e', bg: '#ccfbf1' },
    { label: 'Non-PO spend', icon: Package, value: fmt(summary?.non_po_value), sub: `${nonPoPct}% of purchases`, color: '#b45309', bg: '#fef3c7' },
    { label: 'Outstanding', icon: AlertCircle, value: fmt(summary?.outstanding_amount), sub: `${fmt(summary?.overdue_amount)} overdue`, color: '#dc2626', bg: '#fee2e2' },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
        <p style={{ margin: 0, color: '#6b7280', fontSize: 13 }}>Purchases booked from supplier bills, by bill date.</p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button style={S.btn} onClick={() => setView(v => (v === 'transaction' ? 'supplier' : 'transaction'))}>
            {view === 'transaction' ? <><Users size={14} /> By supplier</> : <><List size={14} /> By bill</>}
          </button>
          <button style={S.btn} onClick={load} title="Refresh"><RefreshCw size={13} /></button>
          <button style={S.btnPrimary} onClick={exportCsv} disabled={!rows.length}><Download size={14} /> CSV</button>
        </div>
      </div>

      <div style={S.kpiGrid}>
        {kpis.map(k => (
          <div key={k.label} style={S.kpiCard}>
            <div style={{ ...S.kpiIcon, background: k.bg }}><k.icon size={18} color={k.color} /></div>
            <div>
              <div style={{ fontSize: 12, color: '#6b7280', fontWeight: 500 }}>{k.label}</div>
              <div style={{ fontSize: 19, fontWeight: 700, color: '#111827' }}>{k.value}</div>
              <div style={{ fontSize: 11, color: '#9ca3af' }}>{k.sub}</div>
            </div>
          </div>
        ))}
      </div>

      <div style={S.filterCard}>
        <div><label style={S.label}>From</label><input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} style={S.input} /></div>
        <div><label style={S.label}>To</label><input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} style={S.input} /></div>
        <div><label style={S.label}>Supplier</label>
          <select value={supplierId} onChange={e => setSupplierId(e.target.value)} style={{ ...S.input, minWidth: 180 }}>
            <option value="">All suppliers</option>
            {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select></div>
        <div><label style={S.label}>Status</label>
          <select value={status} onChange={e => setStatus(e.target.value)} style={{ ...S.input, minWidth: 170 }}>
            <option value="">Booked (approved + paid)</option>
            <option value="all">All statuses</option>
            <option value="approved">Approved</option>
            <option value="part_paid">Part-paid</option>
            <option value="overdue">Overdue</option>
            <option value="paid">Paid</option>
            <option value="pending">Awaiting approval</option>
            <option value="draft">Draft</option>
            <option value="rejected">Rejected</option>
          </select></div>
        <div><label style={S.label}>Search</label>
          <div style={{ position: 'relative' }}>
            <Search size={13} style={{ position: 'absolute', left: 9, top: 10, color: '#9ca3af' }} />
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Bill # or supplier" style={{ ...S.input, paddingLeft: 28, width: 190 }} />
          </div></div>
        {filtersOn && <button style={S.btn} onClick={reset}><X size={13} /> Reset</button>}
      </div>

      <div style={S.tableWrap}>
        {loading ? <div style={{ padding: 50, textAlign: 'center', color: '#9ca3af' }}>Loading purchase data…</div>
          : error ? <div style={{ padding: 50, textAlign: 'center', color: '#dc2626' }}>{error} <button style={S.btn} onClick={load}>Retry</button></div>
          : !rows.length ? (
            <div style={{ padding: 50, textAlign: 'center' }}>
              <BarChart3 size={40} color="#d1d5db" style={{ display: 'block', margin: '0 auto 10px' }} />
              <p style={{ color: '#6b7280', margin: '0 0 10px' }}>{filtersOn ? 'No bills match these filters.' : 'No booked purchases in this financial year yet.'}</p>
              {filtersOn && <button style={S.btnPrimary} onClick={reset}>Clear filters</button>}
            </div>
          ) : view === 'transaction' ? (
            <div style={{ overflowX: 'auto' }}>
              <table style={S.table}>
                <thead><tr>
                  <th style={S.th}>Bill #</th><th style={S.th}>Bill date</th><th style={S.th}>Supplier</th><th style={S.th}>PO</th>
                  <th style={{ ...S.th, ...R }}>Taxable</th><th style={{ ...S.th, ...R }}>GST</th><th style={{ ...S.th, ...R }}>TDS</th>
                  <th style={{ ...S.th, ...R }}>Total</th><th style={{ ...S.th, ...R }}>Balance</th><th style={S.th}>Status</th><th style={S.th}>Due</th>
                </tr></thead>
                <tbody>
                  {rows.map(r => (
                    <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => openBill(r.id)} title="Open the bill">
                      <td style={{ ...S.td, fontWeight: 600, color: 'var(--color-primary, #6B3FDB)', whiteSpace: 'nowrap' }}>{r.bill_number}</td>
                      <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtDate(r.bill_date)}</td>
                      <td style={S.td}>{r.supplier_name || '—'}</td>
                      <td style={{ ...S.td, color: r.po_number ? '#374151' : '#b45309' }}>{r.po_number || 'Non-PO'}</td>
                      <td style={{ ...S.td, ...R }}>{fmtFull(r.taxable_amount)}</td>
                      <td style={{ ...S.td, ...R }}>{fmtFull(r.gst_amount)}</td>
                      <td style={{ ...S.td, ...R }}>{+r.tds_amount ? fmtFull(r.tds_amount) : '—'}</td>
                      <td style={{ ...S.td, ...R, fontWeight: 600 }}>{fmtFull(r.total_amount)}</td>
                      <td style={{ ...S.td, ...R }}>{['approved', 'part_paid', 'overdue'].includes(r.display_status) ? fmtFull(r.balance) : '—'}</td>
                      <td style={S.td}><span style={statusStyle(r.display_status)}>{statusLabel(r.display_status)}</span></td>
                      <td style={{ ...S.td, whiteSpace: 'nowrap', color: r.display_status === 'overdue' ? '#dc2626' : undefined }}>{fmtDate(r.due_date)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr>
                  <td colSpan={4} style={S.foot}>Total · {rows.length} bill{rows.length !== 1 ? 's' : ''}</td>
                  <td style={{ ...S.foot, ...R }}>{fmtFull(tot.taxable)}</td><td style={{ ...S.foot, ...R }}>{fmtFull(tot.gst)}</td><td style={{ ...S.foot, ...R }}>{fmtFull(tot.tds)}</td>
                  <td style={{ ...S.foot, ...R }}>{fmtFull(tot.total)}</td><td style={{ ...S.foot, ...R }}>{fmtFull(tot.balance)}</td><td colSpan={2} style={S.foot} />
                </tr></tfoot>
              </table>
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={S.table}>
                <thead><tr>
                  <th style={S.th}>Supplier</th><th style={{ ...S.th, ...R }}>Bills</th><th style={{ ...S.th, ...R }}>Taxable</th><th style={{ ...S.th, ...R }}>GST</th>
                  <th style={{ ...S.th, ...R }}>Total</th><th style={{ ...S.th, ...R }}>Non-PO</th><th style={{ ...S.th, ...R }}>Outstanding</th><th style={S.th}>Last bill</th>
                </tr></thead>
                <tbody>
                  {supRows.map((s, i) => (
                    <tr key={i}>
                      <td style={S.td}><div style={{ fontWeight: 600 }}>{s.supplier}</div>{s.gstin && <div style={{ fontSize: 11, color: '#6b7280', fontFamily: 'monospace' }}>{s.gstin}</div>}</td>
                      <td style={{ ...S.td, ...R }}>{s.bills}</td><td style={{ ...S.td, ...R }}>{fmtFull(s.taxable)}</td><td style={{ ...S.td, ...R }}>{fmtFull(s.gst)}</td>
                      <td style={{ ...S.td, ...R, fontWeight: 600 }}>{fmtFull(s.total)}</td>
                      <td style={{ ...S.td, ...R, color: s.nonPo > 0 ? '#b45309' : '#9ca3af' }}>{s.nonPo > 0 ? fmtFull(s.nonPo) : '—'}</td>
                      <td style={{ ...S.td, ...R, color: s.outstanding > 0 ? '#dc2626' : '#16a34a', fontWeight: 600 }}>{fmtFull(s.outstanding)}</td>
                      <td style={{ ...S.td, whiteSpace: 'nowrap' }}>{fmtDate(s.last)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr>
                  <td style={S.foot}>Total · {supRows.length} supplier{supRows.length !== 1 ? 's' : ''}</td>
                  <td style={{ ...S.foot, ...R }}>{rows.length}</td><td style={{ ...S.foot, ...R }}>{fmtFull(tot.taxable)}</td><td style={{ ...S.foot, ...R }}>{fmtFull(tot.gst)}</td>
                  <td style={{ ...S.foot, ...R }}>{fmtFull(tot.total)}</td><td style={{ ...S.foot, ...R }}>{fmtFull(supRows.reduce((a, s) => a + s.nonPo, 0))}</td>
                  <td style={{ ...S.foot, ...R }}>{fmtFull(tot.balance)}</td><td style={S.foot} />
                </tr></tfoot>
              </table>
            </div>
          )}
      </div>
    </div>
  );
}
