// frontend/src/features/production/pages/SubcontractOrders.jsx
//
// Subcontracting / job-work orders. Create an order (finished item + component
// materials to send), issue materials to the vendor (stock out), and receive
// finished goods back (stock in). Drives /subcontracting.
import { useState, useEffect, useCallback } from 'react';
import { ShoppingCart } from 'lucide-react';
import { useToast } from '@/context/ToastContext';
import { fmtDate } from '@/utils/dateFormatter';
import api from '@/services/api/client';
import { PageHero, PageShell } from '@/components/pulse-ui';
import PickList, { useProductionLookups, itemLabel, itemSub } from '../components/PickList';

const PURPLE = '#6B3FDB', HEAD = '#4c1d95', INK = '#374151', MUT = '#6b7280';
const card = { background: '#fff', border: '1px solid #ede9fe', borderRadius: 12, padding: 16 };
const th = { textAlign: 'left', padding: '8px 10px', fontSize: 11, color: MUT, fontWeight: 700, textTransform: 'uppercase', borderBottom: '2px solid #ede9fe', whiteSpace: 'nowrap' };
const td = { padding: '8px 10px', fontSize: 13, color: INK, borderBottom: '1px solid #f3f0ff', whiteSpace: 'nowrap' };
const btnP = { background: PURPLE, color: '#fff', border: 'none', borderRadius: 8, padding: '8px 16px', cursor: 'pointer', fontWeight: 700, fontSize: 13 };
const btnS = { background: '#ede9fe', color: PURPLE, border: 'none', borderRadius: 8, padding: '6px 12px', cursor: 'pointer', fontWeight: 600, fontSize: 12 };
const inp = { padding: '7px 10px', border: '1px solid #e9e4ff', borderRadius: 7, fontSize: 13 };
const STATUS = {
  draft: ['#f3f4f6', INK], issued: ['#dbeafe', '#2563eb'], materials_issued: ['#ede9fe', '#6d28d9'],
  partially_received: ['#e0f2fe', '#0369a1'], received: ['#dcfce7', '#16a34a'], closed: ['#dcfce7', '#15803d'], cancelled: ['#fee2e2', '#dc2626'],
};
const chip = (s) => { const [bg, fg] = STATUS[s] || ['#f3f4f6', INK]; return { background: bg, color: fg, padding: '2px 9px', borderRadius: 20, fontSize: 11, fontWeight: 700, textTransform: 'capitalize' }; };

function KPI({ label, value, tint = PURPLE }) {
  return <div style={{ ...card, flex: '1 1 130px', minWidth: 120 }}>
    <div style={{ fontSize: 24, fontWeight: 800, color: tint, lineHeight: 1 }}>{value}</div>
    <div style={{ fontSize: 12, color: MUT, marginTop: 6 }}>{label}</div>
  </div>;
}

export default function SubcontractOrders() {
  const toast = useToast();
  const [orders, setOrders] = useState([]);
  const [dash, setDash] = useState(null);
  const lookups = useProductionLookups();
  const items = lookups.items;
  const [vendors, setVendors] = useState([]);
  const [batches, setBatches] = useState([]);
  const [filter, setFilter] = useState('');
  const [q, setQ] = useState('');
  const [vendorF, setVendorF] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [edit, setEdit] = useState(null);
  const [challan, setChallan] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [detail, setDetail] = useState(null); // {order, materials, transactions}
  const [busy, setBusy] = useState(false);

  const [form, setForm] = useState({ item_id: '', vendor_id: '', production_order_id: '', quantity_ordered: '', service_charge_per_unit: '', expected_date: '', notes: '' });
  const [mats, setMats] = useState([]); // {item_id, qty_per_unit}
  const [recvQty, setRecvQty] = useState('');

  const load = useCallback(async () => {
    try {
      const [o, d] = await Promise.allSettled([
        api.get('/subcontracting/orders', { params: filter ? { status: filter } : {} }),
        api.get('/subcontracting/dashboard'),
      ]);
      if (o.status === 'fulfilled') setOrders(o.value.data || []);
      if (d.status === 'fulfilled') setDash(d.value.data);
    } catch { /* */ }
  }, [filter]);
  const loadRefs = useCallback(async () => {
    try {
      const [vn, po] = await Promise.allSettled([api.get('/subcontracting/vendors'), api.get('/production/orders')]);
      if (vn.status === 'fulfilled') setVendors(vn.value.data || []);
      if (po.status === 'fulfilled') setBatches((Array.isArray(po.value.data) ? po.value.data : []).filter(b => !['completed', 'cancelled'].includes(b.status)));
    } catch { /* */ }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadRefs(); }, [loadRefs]);

  const itemById = (id) => items.find(i => String(i.id) === String(id));

  const addMat = () => setMats(m => [...m, { item_id: '', qty_per_unit: '' }]);
  const setMat = (i, k, v) => setMats(m => m.map((x, j) => j === i ? { ...x, [k]: v } : x));
  const rmMat = (i) => setMats(m => m.filter((_, j) => j !== i));

  const submit = async () => {
    if (!form.item_id || !form.quantity_ordered) return toast.error('Finished item and quantity required');
    const fi = itemById(form.item_id);
    setBusy(true);
    try {
      await api.post('/subcontracting/orders', {
        item_id: Number(form.item_id), item_name: fi?.item_name, uom: fi?.unit_of_measure,
        vendor_id: form.vendor_id ? Number(form.vendor_id) : null,
        production_order_id: form.production_order_id ? Number(form.production_order_id) : null,
        quantity_ordered: Number(form.quantity_ordered),
        service_charge_per_unit: Number(form.service_charge_per_unit || 0),
        expected_date: form.expected_date || null, notes: form.notes || null,
        materials: mats.filter(m => m.item_id && m.qty_per_unit).map(m => {
          const it = itemById(m.item_id);
          return { item_id: Number(m.item_id), item_name: it?.item_name, uom: it?.unit_of_measure, qty_per_unit: Number(m.qty_per_unit), unit_cost: Number(it?.standard_cost || 0) };
        }),
      });
      toast.success('Subcontract order created');
      setShowCreate(false); setForm({ item_id: '', vendor_id: '', production_order_id: '', quantity_ordered: '', service_charge_per_unit: '', expected_date: '', notes: '' }); setMats([]);
      load();
    } catch (e) { toast.error(e.response?.data?.error || 'Create failed'); }
    finally { setBusy(false); }
  };

  const openDetail = async (id) => {
    try { setDetail((await api.get(`/subcontracting/orders/${id}`)).data); setRecvQty(''); setChallan(''); }
    catch { toast.error('Failed to load order'); }
  };
  const saveEdit = async () => {
    setBusy(true);
    try {
      await api.put(`/subcontracting/orders/${edit.id}`, {
        vendor_id: edit.vendor_id || null, expected_date: edit.expected_date || null,
        service_charge_per_unit: edit.service_charge_per_unit === '' ? '' : Number(edit.service_charge_per_unit),
        notes: edit.notes ?? '', production_order_id: edit.production_order_id || null,
        ...(edit.status === 'draft' ? { quantity_ordered: Number(edit.quantity_ordered) } : {}),
      });
      toast.success('Subcontract order updated');
      setEdit(null); load(); if (detail?.order?.id === edit.id) openDetail(edit.id);
    } catch (e) { toast.error(e.response?.data?.error || 'Save failed'); } finally { setBusy(false); }
  };
  const removeDraft = async (r) => {
    if (!window.confirm(`Delete draft ${r.sc_number}?`)) return;
    try { await api.delete(`/subcontracting/orders/${r.id}`); toast.success('Draft deleted'); if (detail?.order?.id === r.id) setDetail(null); load(); }
    catch (e) { toast.error(e.response?.data?.error || 'Delete failed'); }
  };
  const printChallan = (txnType) => {
    const ord = detail.order;
    const txns = detail.transactions.filter(t => t.txn_type === txnType);
    if (!txns.length) return toast.error(txnType === 'material_issue' ? 'Nothing issued yet' : 'Nothing received yet');
    const esc = (v) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const byChallan = {};
    txns.forEach(t => { const k = t.challan_no || '—'; (byChallan[k] = byChallan[k] || []).push(t); });
    const w = window.open('', '_blank');
    if (!w) return toast.error('Allow pop-ups to print the challan');
    const title = txnType === 'material_issue' ? 'Job-Work Delivery Challan (materials sent)' : 'Job-Work Receipt (finished goods received)';
    const blocks = Object.entries(byChallan).map(([no, rows]) => `
      <h2>Challan ${esc(no)} · ${esc(fmtDate(rows[0].txn_date))}</h2>
      <table><thead><tr><th>#</th><th>Item</th><th>Quantity</th><th>UoM</th></tr></thead><tbody>
      ${rows.map((t, i) => `<tr><td>${i + 1}</td><td>${esc(t.item_name)}</td><td>${esc(Number(t.quantity))}</td><td>${esc(t.uom || '')}</td></tr>`).join('')}
      </tbody></table>`).join('');
    w.document.write(`<!doctype html><html><head><title>${esc(ord.sc_number)} challan</title>
      <style>body{font-family:Arial,Helvetica,sans-serif;padding:28px;color:#1f2937}h1{font-size:18px;margin:0 0 4px}h2{font-size:14px;margin:18px 0 6px}
      p{font-size:12px;color:#4b5563;margin:2px 0}table{width:100%;border-collapse:collapse;font-size:12px}th,td{border:1px solid #d1d5db;padding:6px 8px;text-align:left}th{background:#f3f4f6}
      .sig{margin-top:48px;display:flex;justify-content:space-between;font-size:12px}</style></head><body>
      <h1>${title}</h1>
      <p><b>Order:</b> ${esc(ord.sc_number)} &nbsp; <b>Finished item:</b> ${esc(ord.item_name)} &nbsp; <b>Qty ordered:</b> ${esc(Number(ord.quantity_ordered))}</p>
      <p><b>Vendor (job worker):</b> ${esc(ord.vendor_name || '—')} &nbsp; <b>Expected back:</b> ${esc(ord.expected_date ? fmtDate(ord.expected_date) : '—')}</p>
      ${blocks}
      <p style="margin-top:14px">Goods sent for job work and to be returned after processing.</p>
      <div class="sig"><span>Issued by: ____________________</span><span>Received by: ____________________</span></div>
      <script>window.onload=function(){window.print();}</script></body></html>`);
    w.document.close();
  };
  const needle = q.trim().toLowerCase();
  const shownOrders = orders.filter(r =>
    (!vendorF || String(r.vendor_id || '') === vendorF) &&
    (!needle || [r.sc_number, r.item_name, r.vendor_name, r.notes].filter(Boolean).join(' ').toLowerCase().includes(needle)) &&
    (!from || String(r.created_at || '').slice(0, 10) >= from) &&
    (!to || String(r.created_at || '').slice(0, 10) <= to));
  const batchLabel = (b) => `${b.production_order_no || `#${b.id}`} · ${b.product_name || ''}`;
  const act = async (path, body, ok) => {
    setBusy(true);
    try {
      await api.post(`/subcontracting/orders/${detail.order.id}/${path}`, body || {});
      toast.success(ok); await openDetail(detail.order.id); load();
    } catch (e) { toast.error(e.response?.data?.error || 'Action failed'); }
    finally { setBusy(false); }
  };

  const o = detail?.order;

  return (
    <PageShell dock={
      <PageHero
        icon={ShoppingCart}
        eyebrow="Production"
        title="Subcontracting"
        subtitle="Job-work orders — issue materials to a vendor and receive finished goods back"
        actions={<button className="plh-cta"  onClick={() => setShowCreate(v => !v)}>{showCreate ? 'Close' : '+ New Order'}</button>}
      />
    }>

      {dash && (
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
          <KPI label="Total Orders" value={dash.total} />
          <KPI label="Open" value={dash.open} tint="#2563eb" />
          <KPI label="At Vendor" value={dash.at_vendor} tint="#6d28d9" />
          <KPI label="Completed" value={dash.completed} tint="#16a34a" />
          <KPI label="Open Value" value={`₹${Number(dash.open_value || 0).toLocaleString('en-IN')}`} tint="#6B3FDB" />
        </div>
      )}

      {/* CREATE */}
      {showCreate && (
        <div style={{ ...card, marginBottom: 16 }}>
          <h3 style={{ margin: '0 0 12px', color: HEAD, fontSize: 15 }}>New Subcontract Order</h3>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
            <label style={{ fontSize: 12, color: MUT, width: 240 }}>Finished Item *
              <div style={{ marginTop: 3 }}>
                <PickList options={items} value={form.item_id} getLabel={itemLabel} getSub={itemSub} placeholder="Pick an item…"
                  onChange={id => setForm(f => ({ ...f, item_id: id || '' }))} />
              </div></label>
            <label style={{ fontSize: 12, color: MUT }}>Production batch
              <select value={form.production_order_id} onChange={e => setForm(f => ({ ...f, production_order_id: e.target.value }))} style={{ ...inp, display: 'block', marginTop: 3, width: 220 }}>
                <option value="">None</option>{batches.map(b => <option key={b.id} value={b.id}>{batchLabel(b)}</option>)}
              </select></label>
            <label style={{ fontSize: 12, color: MUT }}>Vendor
              <select value={form.vendor_id} onChange={e => setForm(f => ({ ...f, vendor_id: e.target.value }))} style={{ ...inp, display: 'block', marginTop: 3, width: 180 }}>
                <option value="">Select…</option>{vendors.map(v => <option key={v.id} value={v.id}>{v.vendor_name}</option>)}
              </select></label>
            <label style={{ fontSize: 12, color: MUT }}>Quantity *
              <input type="number" value={form.quantity_ordered} onChange={e => setForm(f => ({ ...f, quantity_ordered: e.target.value }))} style={{ ...inp, display: 'block', marginTop: 3, width: 90 }} /></label>
            <label style={{ fontSize: 12, color: MUT }}>Service ₹/unit
              <input type="number" value={form.service_charge_per_unit} onChange={e => setForm(f => ({ ...f, service_charge_per_unit: e.target.value }))} style={{ ...inp, display: 'block', marginTop: 3, width: 100 }} /></label>
            <label style={{ fontSize: 12, color: MUT }}>Expected Date
              <input type="date" value={form.expected_date} onChange={e => setForm(f => ({ ...f, expected_date: e.target.value }))} style={{ ...inp, display: 'block', marginTop: 3 }} /></label>
          </div>
          <div style={{ marginBottom: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: HEAD }}>Components to send (per finished unit)</span>
            <button style={btnS} onClick={addMat}>+ Add Material</button>
          </div>
          {mats.map((m, i) => (
            <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 6, alignItems: 'center' }}>
              <div style={{ flex: '1 1 220px' }}>
                <PickList options={items} value={m.item_id} getLabel={itemLabel} getSub={itemSub} placeholder="Material…"
                  onChange={id => setMat(i, 'item_id', id || '')} />
              </div>
              <input type="number" placeholder="Qty/unit" value={m.qty_per_unit} onChange={e => setMat(i, 'qty_per_unit', e.target.value)} style={{ ...inp, width: 100 }} />
              <span style={{ fontSize: 12, color: MUT }}>{itemById(m.item_id)?.unit_of_measure || ''}</span>
              <button style={{ ...btnS, background: '#fee2e2', color: '#dc2626' }} onClick={() => rmMat(i)}>Remove</button>
            </div>
          ))}
          <div style={{ marginTop: 12 }}>
            <button style={{ ...btnP, opacity: busy ? 0.6 : 1 }} disabled={busy} onClick={submit}>{busy ? 'Saving…' : 'Create Order'}</button>
          </div>
        </div>
      )}

      {/* LIST */}
      <div style={{ ...card, marginBottom: detail ? 16 : 0 }}>
        <div style={{ display: 'flex', gap: 8, marginBottom: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search SC no, item, vendor…" style={{ ...inp, fontSize: 12, minWidth: 200 }} />
          <select aria-label="Status" value={filter} onChange={e => setFilter(e.target.value)} style={{ ...inp, fontSize: 12 }}>
            <option value="">All statuses</option>
            {Object.keys(STATUS).map(s => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
          </select>
          <select aria-label="Vendor" value={vendorF} onChange={e => setVendorF(e.target.value)} style={{ ...inp, fontSize: 12 }}>
            <option value="">All vendors</option>
            {vendors.map(v => <option key={v.id} value={String(v.id)}>{v.vendor_name}</option>)}
          </select>
          <label style={{ fontSize: 12, color: MUT }}>From <input type="date" value={from} onChange={e => setFrom(e.target.value)} style={{ ...inp, fontSize: 12 }} /></label>
          <label style={{ fontSize: 12, color: MUT }}>To <input type="date" value={to} onChange={e => setTo(e.target.value)} style={{ ...inp, fontSize: 12 }} /></label>
          <span style={{ fontSize: 12, color: MUT }}>{shownOrders.length}{shownOrders.length !== orders.length ? ` of ${orders.length}` : ''}</span>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>{['SC #', 'Item', 'Vendor', 'Batch', 'Ordered', 'Received', 'Status', 'Expected', ''].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
            <tbody>
              {shownOrders.map(r => (
                <tr key={r.id} style={{ cursor: 'pointer', background: detail?.order?.id === r.id ? '#faf8ff' : 'transparent' }} onClick={() => openDetail(r.id)}>
                  <td style={{ ...td, fontWeight: 700, color: PURPLE }}>{r.sc_number}</td>
                  <td style={{ ...td, fontWeight: 600 }}>{r.item_name}</td>
                  <td style={td}>{r.vendor_name || '—'}</td>
                  <td style={td}>{(batches.find(b => b.id === r.production_order_id) || {}).production_order_no || (r.production_order_id ? `#${r.production_order_id}` : '—')}</td>
                  <td style={td}>{Number(r.quantity_ordered)}</td>
                  <td style={td}>{Number(r.quantity_received)}</td>
                  <td style={td}><span style={chip(r.status)}>{r.status.replace('_', ' ')}</span></td>
                  <td style={td}>{r.expected_date ? fmtDate(r.expected_date) : '—'}</td>
                  <td style={td} onClick={e => e.stopPropagation()}>
                    <div style={{ display: 'flex', gap: 5 }}>
                      <button style={btnS} onClick={() => openDetail(r.id)}>View</button>
                      {['draft', 'issued'].includes(r.status) && <button style={btnS} onClick={() => setEdit({ ...r, expected_date: r.expected_date ? String(r.expected_date).slice(0, 10) : '', vendor_id: r.vendor_id || '', production_order_id: r.production_order_id || '', service_charge_per_unit: r.service_charge_per_unit ?? '' })}>Edit</button>}
                      {r.status === 'draft' && <button style={{ ...btnS, background: '#fee2e2', color: '#dc2626' }} onClick={() => removeDraft(r)}>Delete</button>}
                    </div>
                  </td>
                </tr>
              ))}
              {shownOrders.length === 0 && <tr><td style={{ ...td, color: MUT }} colSpan={9}>{orders.length ? 'No order matches the filter.' : 'No subcontract orders.'}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {/* DETAIL */}
      {o && (
        <div style={card}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <h3 style={{ margin: 0, color: HEAD, fontSize: 16 }}>{o.sc_number} · {o.item_name} <span style={chip(o.status)}>{o.status.replace('_', ' ')}</span></h3>
            <button style={btnS} onClick={() => setDetail(null)}>Close</button>
          </div>
          <div style={{ display: 'flex', gap: 18, margin: '10px 0', fontSize: 13, flexWrap: 'wrap', color: INK }}>
            <span>Vendor: <b>{o.vendor_name || '—'}</b></span>
            <span>Ordered: <b>{Number(o.quantity_ordered)}</b></span>
            <span>Received: <b>{Number(o.quantity_received)}</b></span>
            <span>Service ₹/unit: <b>{Number(o.service_charge_per_unit)}</b></span>
            <span>Material ₹/unit: <b>{Number(o.material_cost_per_unit)}</b></span>
            <span>Batch: <b>{(batches.find(b => b.id === o.production_order_id) || {}).production_order_no || (o.production_order_id ? `#${o.production_order_id}` : '—')}</b></span>
            {o.notes && <span>Notes: <b>{o.notes}</b></span>}
          </div>

          {/* Actions */}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 14 }}>
            {(['draft', 'issued'].includes(o.status) || ['materials_issued', 'partially_received'].includes(o.status)) && (
              <input placeholder={['draft', 'issued'].includes(o.status) ? `Challan no (blank = CH-${o.id})` : `Vendor challan no (blank = RC-${o.id})`}
                value={challan} onChange={e => setChallan(e.target.value)} style={{ ...inp, width: 220 }} />
            )}
            {['draft', 'issued'].includes(o.status) && <button style={btnP} disabled={busy} onClick={() => act('issue', { challan_no: challan.trim() || `CH-${o.id}` }, 'Materials issued to vendor')}>Issue Materials</button>}
            {['materials_issued', 'partially_received'].includes(o.status) && (
              <>
                <input type="number" placeholder="Recv qty" value={recvQty} onChange={e => setRecvQty(e.target.value)} style={{ ...inp, width: 100 }} />
                <button style={btnP} disabled={busy || !recvQty} onClick={() => act('receive', { quantity: Number(recvQty), challan_no: challan.trim() || `RC-${o.id}` }, 'Finished goods received')}>Receive</button>
              </>
            )}
            <button style={btnS} onClick={() => printChallan('material_issue')}>Print issue challan</button>
            <button style={btnS} onClick={() => printChallan('finished_receipt')}>Print receipt</button>
            {['received', 'partially_received'].includes(o.status) && <button style={btnS} disabled={busy} onClick={() => act('close', {}, 'Order closed')}>Close</button>}
            {['draft', 'issued'].includes(o.status) && <button style={{ ...btnS, background: '#fee2e2', color: '#dc2626' }} disabled={busy} onClick={() => act('cancel', {}, 'Order cancelled')}>Cancel</button>}
          </div>

          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 340px' }}>
              <h4 style={{ margin: '0 0 6px', color: HEAD, fontSize: 13 }}>Materials to Send</h4>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr>{['Item', 'Qty/unit', 'Required', 'Issued'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
                <tbody>
                  {detail.materials.map(m => (
                    <tr key={m.id}><td style={td}>{m.item_name}</td><td style={td}>{Number(m.qty_per_unit)} {m.uom}</td><td style={td}>{Number(m.qty_required)}</td><td style={{ ...td, fontWeight: 600, color: Number(m.qty_issued) > 0 ? '#16a34a' : MUT }}>{Number(m.qty_issued)}</td></tr>
                  ))}
                  {detail.materials.length === 0 && <tr><td style={{ ...td, color: MUT }} colSpan={4}>No materials.</td></tr>}
                </tbody>
              </table>
            </div>
            <div style={{ flex: '1 1 340px' }}>
              <h4 style={{ margin: '0 0 6px', color: HEAD, fontSize: 13 }}>Transactions</h4>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr>{['Type', 'Item', 'Qty', 'Challan', 'Date'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
                <tbody>
                  {detail.transactions.map(t => (
                    <tr key={t.id}><td style={td}><span style={{ background: t.txn_type === 'material_issue' ? '#ede9fe' : '#dcfce7', color: t.txn_type === 'material_issue' ? '#6d28d9' : '#16a34a', padding: '2px 8px', borderRadius: 20, fontSize: 11, fontWeight: 700 }}>{t.txn_type === 'material_issue' ? 'issue' : 'receipt'}</span></td>
                      <td style={td}>{t.item_name}</td><td style={td}>{Number(t.quantity)}</td><td style={td}>{t.challan_no || '—'}</td><td style={td}>{fmtDate(t.txn_date)}</td></tr>
                  ))}
                  {detail.transactions.length === 0 && <tr><td style={{ ...td, color: MUT }} colSpan={5}>No transactions yet.</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {edit && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }} onClick={() => setEdit(null)}>
          <div role="dialog" aria-label="Edit subcontract order" onClick={e => e.stopPropagation()} style={{ ...card, width: 520, maxWidth: '100%' }}>
            <h3 style={{ margin: '0 0 12px', color: HEAD, fontSize: 15 }}>Edit {edit.sc_number}</h3>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <label style={{ fontSize: 12, color: MUT }}>Vendor
                <select value={edit.vendor_id} onChange={e => setEdit(x => ({ ...x, vendor_id: e.target.value }))} style={{ ...inp, display: 'block', marginTop: 3, width: '100%' }}>
                  <option value="">—</option>{vendors.map(v => <option key={v.id} value={v.id}>{v.vendor_name}</option>)}
                </select></label>
              <label style={{ fontSize: 12, color: MUT }}>Production batch
                <select value={edit.production_order_id} onChange={e => setEdit(x => ({ ...x, production_order_id: e.target.value }))} style={{ ...inp, display: 'block', marginTop: 3, width: '100%' }}>
                  <option value="">None</option>
                  {edit.production_order_id && !batches.some(b => String(b.id) === String(edit.production_order_id)) && <option value={edit.production_order_id}>#{edit.production_order_id}</option>}
                  {batches.map(b => <option key={b.id} value={b.id}>{batchLabel(b)}</option>)}
                </select></label>
              <label style={{ fontSize: 12, color: MUT }}>Quantity{edit.status !== 'draft' ? ' (draft only)' : ''}
                <input type="number" value={edit.quantity_ordered} disabled={edit.status !== 'draft'} onChange={e => setEdit(x => ({ ...x, quantity_ordered: e.target.value }))} style={{ ...inp, display: 'block', marginTop: 3, width: '100%', boxSizing: 'border-box' }} /></label>
              <label style={{ fontSize: 12, color: MUT }}>Service ₹/unit
                <input type="number" value={edit.service_charge_per_unit} onChange={e => setEdit(x => ({ ...x, service_charge_per_unit: e.target.value }))} style={{ ...inp, display: 'block', marginTop: 3, width: '100%', boxSizing: 'border-box' }} /></label>
              <label style={{ fontSize: 12, color: MUT }}>Expected date
                <input type="date" value={edit.expected_date} onChange={e => setEdit(x => ({ ...x, expected_date: e.target.value }))} style={{ ...inp, display: 'block', marginTop: 3, width: '100%', boxSizing: 'border-box' }} /></label>
            </div>
            <label style={{ fontSize: 12, color: MUT, display: 'block', marginTop: 10 }}>Notes
              <textarea rows={2} value={edit.notes || ''} onChange={e => setEdit(x => ({ ...x, notes: e.target.value }))} style={{ ...inp, display: 'block', marginTop: 3, width: '100%', boxSizing: 'border-box' }} /></label>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
              <button style={btnS} onClick={() => setEdit(null)}>Cancel</button>
              <button style={btnP} disabled={busy} onClick={saveEdit}>{busy ? 'Saving…' : 'Save'}</button>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}
