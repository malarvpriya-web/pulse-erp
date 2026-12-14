import { useCallback, useEffect, useState } from 'react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import PickList, { useProductionLookups, itemLabel, itemSub } from './PickList';

/* Phantom flag + co-/by-product outputs of one BOM (drives /mfg). This was its
 * own "BOM Modeling" tab with a second BOM list; it now lives inside the BOM
 * Builder next to the components and routing of the same BOM. */

const PURPLE = '#6B3FDB', HEAD = '#4c1d95', INK = '#374151', MUT = '#6b7280';
const th = { textAlign: 'left', padding: '8px 10px', fontSize: 11, color: MUT, fontWeight: 700, textTransform: 'uppercase', borderBottom: '2px solid #ede9fe' };
const td = { padding: '8px 10px', fontSize: 13, color: INK, borderBottom: '1px solid #f3f0ff' };
const inp = { padding: '7px 10px', border: '1px solid #e9e4ff', borderRadius: 7, fontSize: 13 };

export default function BomOutputsPanel({ bom, onChanged, frozen }) {
  const toast = useToast();
  const lookups = useProductionLookups();
  const [phantom, setPhantom] = useState(!!bom.is_phantom);
  const [outputs, setOutputs] = useState([]);
  const [form, setForm] = useState({ item_id: '', output_type: 'co', qty_per_parent: '', cost_share_pct: '' });

  const load = useCallback(async () => {
    try { setOutputs((await api.get(`/mfg/boms/${bom.id}/outputs`)).data || []); } catch { setOutputs([]); }
  }, [bom.id]);
  useEffect(() => { setPhantom(!!bom.is_phantom); load(); }, [bom.id, bom.is_phantom, load]);

  const togglePhantom = async (val) => {
    try {
      const { data } = await api.patch(`/mfg/boms/${bom.id}/phantom`, { is_phantom: val });
      setPhantom(!!data.is_phantom);
      toast.success(`Phantom ${val ? 'on' : 'off'}`);
      onChanged && onChanged();
    } catch (e) { toast.error(e.response?.data?.error || 'Failed'); }
  };
  const addOutput = async () => {
    if (!form.item_id || !form.qty_per_parent) return toast.error('Item and qty per parent are required');
    const it = lookups.items.find(i => String(i.id) === String(form.item_id));
    try {
      await api.post(`/mfg/boms/${bom.id}/outputs`, {
        item_id: Number(form.item_id), item_name: it?.item_name, uom: it?.unit_of_measure,
        output_type: form.output_type, qty_per_parent: Number(form.qty_per_parent), cost_share_pct: Number(form.cost_share_pct || 0),
      });
      setForm({ item_id: '', output_type: 'co', qty_per_parent: '', cost_share_pct: '' });
      load(); toast.success('Output added');
    } catch (e) { toast.error(e.response?.data?.error || 'Failed'); }
  };
  const delOutput = async (oid) => {
    try { await api.delete(`/mfg/outputs/${oid}`); load(); } catch (e) { toast.error(e.response?.data?.error || 'Delete failed'); }
  };

  return (
    <div style={{ padding: 16 }}>
      <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer', marginBottom: 16, fontSize: 13, color: INK }}>
        <input type="checkbox" checked={phantom} onChange={e => togglePhantom(e.target.checked)} style={{ marginTop: 3 }} />
        <span><strong>Phantom BOM</strong> — MRP blows straight through it to its components and never plans it as its own order (for kits and sub-assemblies that are never stocked).</span>
      </label>

      <h4 style={{ margin: '0 0 4px', color: HEAD, fontSize: 14 }}>Co-products & by-products</h4>
      <p style={{ margin: '0 0 12px', fontSize: 12, color: MUT }}>The BOM product is the main output. Extra outputs listed here are received into stock when an order completes, and count as supply in MRP.</p>
      {!frozen && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 12 }}>
          <div style={{ flex: '1 1 220px' }}>
            <PickList options={lookups.items} value={form.item_id} getLabel={itemLabel} getSub={itemSub} placeholder="Pick an item…"
              onChange={id => setForm(f => ({ ...f, item_id: id || '' }))} />
          </div>
          <select aria-label="Output type" value={form.output_type} onChange={e => setForm(f => ({ ...f, output_type: e.target.value }))} style={inp}>
            <option value="co">Co-product</option><option value="by">By-product</option>
          </select>
          <input type="number" placeholder="Qty / parent" value={form.qty_per_parent} onChange={e => setForm(f => ({ ...f, qty_per_parent: e.target.value }))} style={{ ...inp, width: 100 }} />
          <input type="number" placeholder="Cost share %" value={form.cost_share_pct} onChange={e => setForm(f => ({ ...f, cost_share_pct: e.target.value }))} style={{ ...inp, width: 110 }} />
          <button onClick={addOutput} style={{ background: PURPLE, color: '#fff', border: 'none', borderRadius: 8, padding: '7px 14px', cursor: 'pointer', fontWeight: 700, fontSize: 13 }}>Add</button>
        </div>
      )}
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr>{['Item', 'Type', 'Qty / parent', 'Cost share', ''].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
        <tbody>
          {outputs.map(o => (
            <tr key={o.id}>
              <td style={{ ...td, fontWeight: 600 }}>{o.item_name}</td>
              <td style={td}><span style={{ background: o.output_type === 'by' ? '#ede9fe' : '#e0f2fe', color: o.output_type === 'by' ? '#6d28d9' : '#0369a1', padding: '2px 8px', borderRadius: 20, fontSize: 11, fontWeight: 700 }}>{o.output_type === 'by' ? 'by-product' : 'co-product'}</span></td>
              <td style={td}>{Number(o.qty_per_parent)} {o.uom || ''}</td>
              <td style={td}>{Number(o.cost_share_pct)}%</td>
              <td style={td}>{!frozen && <button aria-label="Remove" onClick={() => delOutput(o.id)} style={{ background: '#fee2e2', color: '#dc2626', border: 'none', borderRadius: 6, padding: '4px 10px', cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>Remove</button>}</td>
            </tr>
          ))}
          {outputs.length === 0 && <tr><td style={{ ...td, color: MUT }} colSpan={5}>No extra outputs.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
