import { useEffect, useMemo, useState } from 'react';
import { BarChart3, Calendar } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { fmtL, fmtNum } from '@/utils/format';
import { PageLayout, PageHeader, TableContainer, EmptyState, PageHero, PageShell } from '@/components/pulse-ui';

/*
 * Inventory Report — ₹-value view of the stock ledger, per store & financial year.
 * Same underlying data as the Stores Dashboard (stock_ledger); this page is the
 * money view of it. FY follows the app-wide April–March convention.
 *
 * Tabs:
 *   Day Report      — daily purchased/used ₹ for the store
 *   Purchased (₹)   — monthwise category pivot of purchase value
 *   Used (₹)        — monthwise category pivot of consumption value
 *   Balance (₹)     — monthwise category pivot of running stock value
 *   (Reorder → purchase request lives in Stock Control → Alerts; not repeated here.)
 */

const TABS = [
  { key: 'day',         label: 'Day Report' },
  { key: 'purchased',   label: 'Purchased (₹)' },
  { key: 'used',        label: 'Used (₹)' },
  { key: 'balance',     label: 'Balance (₹)' },
];

// Which category-pivot array each tab renders in the 12 monthly columns.
const PIVOT_FIELD = { purchased: 'purchased', used: 'used', balance: 'balance' };

// Stable empty fallbacks so referential identity is preserved across renders
// (keeps useMemo deps honest when the report hasn't loaded yet).
const EMPTY_ARR = [];
const DEFAULT_MONTHS = ['Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar'];

// Build the last N financial years as { year, label } (April–March).
function fyOptions(count = 5) {
  const now = new Date();
  const cur = (now.getMonth() + 1) >= 4 ? now.getFullYear() : now.getFullYear() - 1;
  return Array.from({ length: count }, (_, i) => {
    const y = cur - i;
    return { year: y, label: `FY${y}-${String(y + 1).slice(-2)} (Apr ${y} - Mar ${y + 1})` };
  });
}

function toCSV(filename, header, rows) {
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const body = [header.map(esc).join(','), ...rows.map(r => r.map(esc).join(','))].join('\n');
  const blob = new Blob([body], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function InventoryReport() {
  const toast = useToast();
  const FY_OPTS = useMemo(() => fyOptions(5), []);

  const [stores, setStores] = useState([]);
  const [storeId, setStoreId] = useState('all');
  const [fyYear, setFyYear] = useState(FY_OPTS[0].year);
  const [tab, setTab] = useState('day');

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Load store list once.
  useEffect(() => {
    api.get('/inventory/warehouses')
      .then(res => setStores(Array.isArray(res.data) ? res.data : []))
      .catch(() => setStores([]));
  }, []);

  // Load the report whenever store or FY changes.
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    api.get('/inventory/inventory-report/monthwise', { params: { warehouse_id: storeId, fy: fyYear } })
      .then(res => { if (alive) setData(res.data); })
      .catch(e => { if (alive) setError(e?.response?.data?.error || e.message || 'Failed to load report'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [storeId, fyYear]);

  const monthLabels = data?.month_labels ?? DEFAULT_MONTHS;
  const categories = data?.categories ?? EMPTY_ARR;
  const days = data?.days ?? EMPTY_ARR;

  const storeName = storeId === 'all'
    ? 'All Stores'
    : (stores.find(s => String(s.id) === String(storeId))?.warehouse_name || `Store ${storeId}`);

  // ── Column totals (footer) for the active pivot tab ──
  const pivotField = PIVOT_FIELD[tab];
  const pivotTotals = useMemo(() => {
    if (!pivotField) return null;
    const monthly = new Array(12).fill(0);
    let opening = 0, total = 0, closing = 0;
    categories.forEach(c => {
      opening += c.opening_value;
      closing += c.closing_value;
      (c[pivotField] || []).forEach((v, i) => { monthly[i] += v; total += v; });
    });
    return { opening, monthly, total, closing };
  }, [categories, pivotField]);

  // ── Downloads (exports the currently active tab) ──
  const download = () => {
    const stamp = new Date().toISOString().split('T')[0];
    const fyLbl = data?.fy?.label || `FY${fyYear}`;
    if (tab === 'day') {
      toCSV(`day-report-${stamp}.csv`, ['Date', 'Purchased (₹)', 'Used (₹)', 'Net (₹)', 'Transactions'],
        days.map(d => [d.day, d.purchased, d.used, d.net, d.txns]));
    } else {
      const header = ['Category', 'Opening Stock (₹)', ...monthLabels.map(m => `${m} (₹)`), 'Total (₹)', 'Closing Balance (₹)'];
      const rows = categories.map(c => [
        c.category, c.opening_value, ...c[pivotField], c[pivotField].reduce((a, b) => a + b, 0), c.closing_value,
      ]);
      toCSV(`${tab}-report-${stamp}.csv`, header, rows);
    }
    toast.success(`${TABS.find(t => t.key === tab)?.label} exported (${storeName}, ${fyLbl})`);
  };

  const th = { padding: '9px 12px', textAlign: 'right', fontWeight: 600, color: '#374151', borderBottom: '1px solid #e5e7eb', whiteSpace: 'nowrap', fontSize: 12 };
  const thL = { ...th, textAlign: 'left' };
  const td = { padding: '8px 12px', textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' };
  const tdL = { ...td, textAlign: 'left' };

  return (
    <PageShell dock={
      <>
        <PageHero
          icon={BarChart3}
          eyebrow="Inventory"
          title="Inventory Report"
          subtitle={`₹-value view of the stock ledger — ${storeName}${data?.fy ? ` · ${data.fy.label}` : ''}`}
          actions={<button className="plh-cta" onClick={download} disabled={loading}>
            ⬇ Download
          </button>}
        />
        <div className="plh-toolbar">
          {<div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
            <select value={storeId} onChange={e => setStoreId(e.target.value)} className="pl-icon-btn">
              <option value="all">All Stores</option>
              {stores.map(s => <option key={s.id} value={s.id}>{s.warehouse_name || s.name}</option>)}
            </select>
            <select value={fyYear} onChange={e => setFyYear(+e.target.value)} className="pl-icon-btn">
              {FY_OPTS.map(o => <option key={o.year} value={o.year}>{o.label}</option>)}
            </select>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              {TABS.map(t => (
                <button
                  key={t.key}
                  type="button"
                  className={`pl-icon-btn${tab === t.key ? ' pl-active' : ''}`}
                  onClick={() => setTab(t.key)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>}
        </div>
      </>
    }>


      {error && (
        <div style={{ background: '#fee2e2', color: '#dc2626', borderRadius: 8, padding: '10px 16px', marginBottom: 16, fontSize: 13, fontWeight: 600 }}>{error}</div>
      )}

      {!error && (
        <>
          {/* ── Category pivot tabs (Purchased / Used / Balance) ── */}
          {pivotField && (
            <TableContainer
              loading={loading}
              isEmpty={categories.length === 0}
              emptyState={<EmptyState icon={BarChart3} title="No ledger data" subtitle="No ledger data for this store and financial year." />}
            >
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ background: '#f9fafb' }}>
                    <th style={thL}>Category</th>
                    <th style={th}>Opening</th>
                    {monthLabels.map(m => <th key={m} style={th}>{m}</th>)}
                    <th style={{ ...th, background: '#f3f4f6' }}>Total</th>
                    <th style={{ ...th, background: '#f3f4f6' }}>Closing</th>
                  </tr>
                </thead>
                <tbody>
                  {categories.map((c, i) => {
                    const rowTotal = c[pivotField].reduce((a, b) => a + b, 0);
                    return (
                      <tr key={c.category} style={{ borderBottom: '1px solid #f3f4f6', background: i % 2 ? '#fafafa' : '#fff' }}>
                        <td style={{ ...tdL, fontWeight: 600 }}>{c.category}</td>
                        <td style={{ ...td, color: '#6b7280' }}>{fmtL(c.opening_value)}</td>
                        {c[pivotField].map((v, j) => (
                          <td key={j} style={{ ...td, color: v ? '#111827' : '#d1d5db' }}>{v ? fmtL(v) : '—'}</td>
                        ))}
                        <td style={{ ...td, fontWeight: 700, background: '#f9fafb' }}>{fmtL(rowTotal)}</td>
                        <td style={{ ...td, fontWeight: 700, background: '#f9fafb', color: '#6B3FDB' }}>{fmtL(c.closing_value)}</td>
                      </tr>
                    );
                  })}
                </tbody>
                {pivotTotals && (
                  <tfoot>
                    <tr style={{ borderTop: '2px solid #e5e7eb', background: '#f9fafb', fontWeight: 700 }}>
                      <td style={tdL}>Total</td>
                      <td style={td}>{fmtL(pivotTotals.opening)}</td>
                      {pivotTotals.monthly.map((v, j) => <td key={j} style={td}>{v ? fmtL(v) : '—'}</td>)}
                      <td style={{ ...td, background: '#f3f4f6' }}>{fmtL(pivotTotals.total)}</td>
                      <td style={{ ...td, background: '#f3f4f6', color: '#6B3FDB' }}>{fmtL(pivotTotals.closing)}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
              <div style={{ padding: '8px 14px', fontSize: 11, color: '#9ca3af', borderTop: '1px solid #f3f4f6' }}>
                Closing = Opening + Purchased − Used · Total = sum of {monthLabels.length} monthly columns · values in ₹ (K/L/Cr)
              </div>
            </TableContainer>
          )}

          {/* ── Day Report ── */}
          {tab === 'day' && (
            <TableContainer
              loading={loading}
              isEmpty={days.length === 0}
              emptyState={<EmptyState icon={Calendar} title="No movements" subtitle="No stock movements recorded for this store and financial year." />}
            >
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ background: '#f9fafb' }}>
                    <th style={thL}>Date</th>
                    <th style={th}>Purchased</th>
                    <th style={th}>Used</th>
                    <th style={th}>Net</th>
                    <th style={th}>Transactions</th>
                  </tr>
                </thead>
                <tbody>
                  {days.map((d, i) => (
                    <tr key={d.day} style={{ borderBottom: '1px solid #f3f4f6', background: i % 2 ? '#fafafa' : '#fff' }}>
                      <td style={tdL}>{d.day}</td>
                      <td style={{ ...td, color: '#16a34a' }}>{fmtL(d.purchased)}</td>
                      <td style={{ ...td, color: '#dc2626' }}>{fmtL(d.used)}</td>
                      <td style={{ ...td, fontWeight: 600 }}>{fmtL(d.net)}</td>
                      <td style={td}>{fmtNum(d.txns)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableContainer>
          )}

        </>
      )}
    </PageShell>
  );
}
