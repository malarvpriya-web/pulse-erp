import { useState, useEffect } from 'react';
import { Calculator } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell } from '@/components/pulse-ui';

/**
 * Inventory → Planning → EOQ Calculator.
 *
 * Moved here 30 Nov 26 from Procurement → "MRP Planning", which was not MRP:
 * its other two tabs (reorder alerts, purchase suggestions) repeated Inventory
 * → Stock Control → Alerts, and real MRP lives in Production → Planning. The
 * order-quantity calculation is a planning tool, so it sits with Planning.
 */
const fmt = n => `₹${parseFloat(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

export default function EoqCalculator({ embedded = false }) {
  const [items, setItems] = useState([]);
  const [itemId, setItemId] = useState('');
  const [eoq, setEoq] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    api.get('/inventory/items')
      .then(r => setItems(Array.isArray(r.data) ? r.data : (r.data?.items || r.data?.data || [])))
      .catch(() => setItems([]));
  }, []);

  const calc = async () => {
    if (!itemId) return;
    setBusy(true); setErr('');
    try {
      const r = await api.get('/procurement/analytics/eoq', { params: { item_id: itemId } });
      setEoq(r.data);
    } catch (e) {
      setEoq(null);
      setErr(e.response?.status === 403 ? 'You need Procurement view access to run the EOQ calculation.' : (e.response?.data?.error || 'Could not calculate EOQ for this item.'));
    } finally { setBusy(false); }
  };

  const card = { background: '#fff', borderRadius: 12, padding: 24, boxShadow: '0 1px 3px rgba(0,0,0,.07)' };

  return (
    <PageShell embedded={embedded} dock={embedded ? null : (
      <PageHero icon={Calculator} eyebrow="Inventory" title="EOQ Calculator"
        subtitle="Economic order quantity and reorder point from 12 months of consumption" />
    )}>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(260px, 360px) 1fr', gap: 20 }}>
        <div style={card}>
          <h3 style={{ margin: '0 0 8px', fontSize: 15, fontWeight: 700, color: '#111' }}>EOQ Calculator</h3>
          <p style={{ margin: '0 0 18px', fontSize: 12, color: '#6b7280' }}>Uses the item's 12-month consumption, its cost, and the ordering and holding costs from Procurement Settings → Total Cost of Ownership.</p>
          <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 4 }}>Item *</label>
          <select value={itemId} onChange={e => { setItemId(e.target.value); setEoq(null); }}
            style={{ width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 8, fontSize: 13, marginBottom: 14 }}>
            <option value="">Select item…</option>
            {items.map(it => <option key={it.id} value={it.id}>{it.item_name} ({it.item_code})</option>)}
          </select>
          <button onClick={calc} disabled={busy || !itemId} className="pulse-btn-primary"
            style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, opacity: itemId ? 1 : 0.5 }}>
            <Calculator size={16} /> {busy ? 'Calculating…' : 'Calculate EOQ'}
          </button>
          {err && <div style={{ marginTop: 12, fontSize: 12, color: '#b91c1c' }}>{err}</div>}
        </div>

        <div style={card}>
          {!eoq ? (
            <div style={{ minHeight: 200, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#9ca3af', flexDirection: 'column', gap: 12 }}>
              <Calculator size={40} style={{ opacity: 0.3 }} />
              <p style={{ margin: 0, fontSize: 13 }}>Select an item and click Calculate EOQ</p>
            </div>
          ) : (
            <>
              <h3 style={{ margin: '0 0 20px', fontSize: 15, fontWeight: 700 }}>{eoq.item_name}</h3>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 16, marginBottom: 24 }}>
                {[
                  { label: 'Annual Demand', value: `${Number(eoq.annual_demand || 0).toFixed(0)} units` },
                  { label: 'EOQ (Optimal Order Qty)', value: `${Number(eoq.eoq || 0).toFixed(0)} units`, highlight: true },
                  { label: 'Reorder Point', value: `${Number(eoq.reorder_point || 0).toFixed(0)} units` },
                  { label: 'Unit Cost', value: fmt(eoq.unit_cost) },
                  { label: 'Annual Ordering Cost', value: fmt(eoq.annual_ordering_cost) },
                  { label: 'Annual Holding Cost', value: fmt(eoq.annual_holding_cost) },
                ].map(({ label, value, highlight }) => (
                  <div key={label} style={{ background: highlight ? 'var(--color-primary-bg, #f5f3ff)' : '#f9fafb', borderRadius: 10, padding: '14px 16px', border: highlight ? '1.5px solid var(--color-primary, #6B3FDB)' : '1px solid #f0f0f4' }}>
                    <div style={{ fontSize: 11, color: '#6b7280', marginBottom: 4 }}>{label}</div>
                    <div style={{ fontSize: 20, fontWeight: 700, color: highlight ? 'var(--color-primary, #6B3FDB)' : '#111' }}>{value}</div>
                  </div>
                ))}
              </div>
              {eoq.expected_delivery_date && (
                <div style={{ background: '#f0fdf4', borderRadius: 8, padding: '12px 16px', fontSize: 13, color: '#166534' }}>
                  <strong>Expected delivery if ordered today:</strong> {new Date(eoq.expected_delivery_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </PageShell>
  );
}
