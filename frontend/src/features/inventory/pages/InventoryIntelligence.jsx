// frontend/src/features/inventory/pages/InventoryIntelligence.jsx
// Landed Costs: freight, duty, insurance and other charges on a PO, spread over its items.
// (Reorder alerts live in Stock Control -> Alerts, store transfers in Stock Control -> Store Transfers,
//  ABC in Planning Parameters, slow movers in Inventory Health.)
import React, { useState, useEffect, useCallback } from 'react';
import api from '@/services/api/client';
import { Receipt } from 'lucide-react';
import { useToast } from '@/context/ToastContext';
import { TableContainer, EmptyState, PageHero, PageShell } from '@/components/pulse-ui';
import ListFilters, { useListFilters } from '@/features/procurement/components/ListFilters';

const fmt = (n) => `₹${parseFloat(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const cardStyle = { background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, overflow: 'hidden', marginBottom: 16 };
const thStyle = { padding: '10px 16px', textAlign: 'left', fontWeight: 600, fontSize: 12, color: '#6b7280', background: '#fafafa', borderBottom: '1px solid #f0f0f4', whiteSpace: 'nowrap' };
const tdStyle = { padding: '10px 16px', fontSize: 13, color: '#111827', borderBottom: '1px solid #f8f8fc' };
const EMPTY = { po_id: '', freight_cost: 0, customs_duty: 0, insurance: 0, other_charges: 0, allocation_method: 'value' };

export default function InventoryIntelligence() {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [showNewLanded, setShowNewLanded] = useState(false);
  const [landedForm, setLandedForm] = useState(EMPTY);

  const load = useCallback(async () => {
    try {
      const r = await api.get('/inventory/landed-costs');
      setRows(Array.isArray(r.data) ? r.data : (r.data?.data || []));
    } catch { setRows([]); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const f = useListFilters(rows, {
    search: (lc) => [lc.po_number, lc.vendor_name, lc.po_id && String(lc.po_id)],
    selects: [
      { key: 'status', label: 'Status', plural: 'statuses', get: (lc) => lc.status },
      { key: 'method', label: 'Method', plural: 'methods', get: (lc) => lc.allocation_method },
    ],
  });
  const landedCosts = f.rows;

  const createLandedCost = async () => {
    if (!landedForm.po_id) { toast.error('Enter the PO ID'); return; }
    try {
      await api.post('/inventory/landed-costs', landedForm);
      toast.success('Landed cost saved');
      setShowNewLanded(false);
      setLandedForm(EMPTY);
      load();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Failed to save landed cost');
    }
  };

  const allocateLanded = async (id) => {
    try {
      const res = await api.post(`/inventory/landed-costs/${id}/allocate`);
      toast.success(`Costs allocated to ${res.data.allocated_items?.length || 0} item(s)`);
      load();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Failed to allocate landed costs');
    }
  };

  return (
    <PageShell dock={
      <PageHero
        icon={Receipt}
        eyebrow="Inventory"
        title="Landed Costs"
        subtitle="Add freight, duty, insurance and other charges to a PO and spread them over its items' cost"
      />
    }>
      <ListFilters f={f} placeholder="Search PO or vendor" />
        <div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 16 }}>
            <button onClick={() => setShowNewLanded(true)} style={{ padding: '8px 16px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>
              + New Landed Cost
            </button>
          </div>

          {showNewLanded && (
            <div style={{ ...cardStyle, padding: 20, marginBottom: 16 }}>
              <h3 style={{ margin: '0 0 16px', fontSize: 15 }}>New Landed Cost Entry</h3>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12 }}>
                {[
                  { label: 'PO ID', key: 'po_id', type: 'number' },
                  { label: 'Freight Cost', key: 'freight_cost', type: 'number' },
                  { label: 'Customs Duty', key: 'customs_duty', type: 'number' },
                  { label: 'Insurance', key: 'insurance', type: 'number' },
                  { label: 'Other Charges', key: 'other_charges', type: 'number' }
                ].map(f => (
                  <div key={f.key}>
                    <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>{f.label}</label>
                    <input type={f.type} value={landedForm[f.key]} onChange={e => setLandedForm(p => ({ ...p, [f.key]: e.target.value }))}
                      style={{ width: '100%', padding: '8px 12px', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' }} />
                  </div>
                ))}
                <div>
                  <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Allocation Method</label>
                  <select value={landedForm.allocation_method} onChange={e => setLandedForm(p => ({ ...p, allocation_method: e.target.value }))}
                    style={{ width: '100%', padding: '8px 12px', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 13 }}>
                    <option value="value">By Value</option>
                    <option value="qty">By Quantity</option>
                    <option value="weight">By Weight</option>
                  </select>
                </div>
              </div>
              <div style={{ marginTop: 12, padding: '12px 16px', background: '#f0ebff', borderRadius: 8, fontSize: 13 }}>
                Total Landed Cost: <strong>{fmt(Object.keys(landedForm).filter(k => ['freight_cost','customs_duty','insurance','other_charges'].includes(k)).reduce((s, k) => s + parseFloat(landedForm[k] || 0), 0))}</strong>
              </div>
              <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
                <button onClick={createLandedCost} style={{ padding: '8px 16px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13 }}>Save & Preview Allocation</button>
                <button onClick={() => setShowNewLanded(false)} style={{ padding: '8px 16px', background: '#f5f3ff', color: '#6b7280', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13 }}>Cancel</button>
              </div>
            </div>
          )}

          <TableContainer
            isEmpty={landedCosts.length === 0}
            emptyState={<EmptyState icon={Receipt} title="No landed cost entries yet" />}
            rowCount={landedCosts.length}
          >
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>{['PO Number', 'Vendor', 'Freight', 'Customs', 'Insurance', 'Other', 'Total', 'Method', 'Status', 'Actions'].map(h => <th key={h} style={thStyle}>{h}</th>)}</tr></thead>
              <tbody>
                {landedCosts.map((lc, i) => (
                  <tr key={i} style={{ background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                    <td style={{ ...tdStyle, fontWeight: 600 }}>{lc.po_number || `PO-${lc.po_id}`}</td>
                    <td style={tdStyle}>{lc.vendor_name || '-'}</td>
                    <td style={tdStyle}>{fmt(lc.freight_cost)}</td>
                    <td style={tdStyle}>{fmt(lc.customs_duty)}</td>
                    <td style={tdStyle}>{fmt(lc.insurance)}</td>
                    <td style={tdStyle}>{fmt(lc.other_charges)}</td>
                    <td style={{ ...tdStyle, fontWeight: 700, color: '#6B3FDB' }}>{fmt(lc.total_landed_cost)}</td>
                    <td style={tdStyle}>{lc.allocation_method}</td>
                    <td style={tdStyle}><span style={{ padding: '2px 8px', borderRadius: 4, fontSize: 11, background: lc.status === 'allocated' ? '#d1fae5' : '#ede9fe', color: lc.status === 'allocated' ? '#065f46' : '#5b21b6' }}>{lc.status}</span></td>
                    <td style={tdStyle}>
                      {lc.status !== 'allocated' && (
                        <button onClick={() => allocateLanded(lc.id)} style={{ padding: '4px 10px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12 }}>Allocate</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableContainer>
        </div>
    </PageShell>
  );
}
