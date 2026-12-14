import { useEffect, useState } from 'react';
import api from '@/services/api/client';
import { fmtDate } from '@/utils/dateFormatter';
import PickList, { useProductionLookups, itemLabel, itemSub } from './PickList';

/* Pieces of the production order detail page: the edit dialog, the "linked
 * records" card, and the Scrap & Rework tab (scrap, component installs,
 * rework + retest). Kept here so ProductionDetail stays readable. */

const lbl = { fontSize: 12, fontWeight: 600, color: '#374151', display: 'block', marginBottom: 4 };
const inp = { width: '100%', padding: '8px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' };
const btnPri = { padding: '8px 20px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600 };
const btnSec = { padding: '8px 16px', border: '1px solid #e5e7eb', borderRadius: 8, background: '#fff', cursor: 'pointer', fontSize: 13 };
const card = { background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', padding: 20 };
const errText = (e, fallback) => e?.response?.data?.error || fallback;

export function Dialog({ title, onClose, children, width = 460 }) {
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}
      onClick={onClose}>
      <div role="dialog" aria-label={title} onClick={e => e.stopPropagation()}
        style={{ background: '#fff', borderRadius: 12, padding: 24, width, maxWidth: '100%', maxHeight: 'calc(100vh - 48px)', overflowY: 'auto', boxShadow: '0 8px 30px rgba(0,0,0,0.15)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{title}</h3>
          <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', fontSize: 20, cursor: 'pointer', color: '#6b7280' }}>×</button>
        </div>
        {children}
      </div>
    </div>
  );
}

/* ── Edit order ───────────────────────────────────────────────────────── */
export function OrderEditDialog({ order, onClose, onSaved, toast }) {
  const lookups = useProductionLookups();
  const [boms, setBoms] = useState([]);
  const [saving, setSaving] = useState(false);
  const [f, setF] = useState({
    product_id: order.product_id || '', product_name: order.product_name || '',
    quantity_planned: order.quantity_planned || '', priority: order.priority || 'medium',
    planned_start_date: order.planned_start_date ? String(order.planned_start_date).slice(0, 10) : '',
    planned_end_date: order.planned_end_date ? String(order.planned_end_date).slice(0, 10) : '',
    bom_id: order.bom_id || '', batch_number: order.batch_number || '', serial_number: order.serial_number || '',
    project_id: order.project_id || '', sales_order_id: order.sales_order_id || '',
    customer_ref: order.customer_ref || '', notes: order.notes || '',
  });
  useEffect(() => { api.get('/bom/bom').then(r => setBoms(Array.isArray(r.data) ? r.data : [])).catch(() => {}); }, []);
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));

  const save = async () => {
    if (!(parseFloat(f.quantity_planned) > 0)) return toast.error('Quantity must be more than zero');
    if (f.planned_start_date && f.planned_end_date && f.planned_end_date < f.planned_start_date) return toast.error('Planned end is before planned start');
    setSaving(true);
    try {
      await api.put(`/production/orders/${order.id}`, {
        ...f,
        quantity_planned: parseFloat(f.quantity_planned),
        product_id: f.product_id || null, bom_id: f.bom_id || null,
        project_id: f.project_id || null, sales_order_id: f.sales_order_id || null,
        planned_start_date: f.planned_start_date || null, planned_end_date: f.planned_end_date || null,
      });
      toast.success('Order updated');
      onSaved();
    } catch (e) { toast.error(errText(e, 'Failed to save order')); } finally { setSaving(false); }
  };

  return (
    <Dialog title={`Edit ${order.production_order_no || 'order'}`} onClose={onClose} width={560}>
      <div style={{ marginBottom: 12 }}>
        <label style={lbl}>Product *</label>
        <PickList options={lookups.items} value={f.product_id} freeText textValue={f.product_name}
          getLabel={itemLabel} getSub={itemSub} placeholder="Pick the item being made…"
          onChange={(id, row, text) => setF(p => ({ ...p, product_id: id || '', product_name: row ? itemLabel(row) : (text ?? '') }))} />
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
        <div><label style={lbl}>Planned Quantity *</label><input type="number" min="0" style={inp} value={f.quantity_planned} onChange={e => set('quantity_planned', e.target.value)} /></div>
        <div><label style={lbl}>Priority</label>
          <select style={inp} value={f.priority} onChange={e => set('priority', e.target.value)}>
            {['low', 'medium', 'high', 'critical'].map(p => <option key={p}>{p}</option>)}
          </select></div>
        <div><label style={lbl}>Planned Start</label><input type="date" style={inp} value={f.planned_start_date} onChange={e => set('planned_start_date', e.target.value)} /></div>
        <div><label style={lbl}>Planned End</label><input type="date" style={inp} value={f.planned_end_date} onChange={e => set('planned_end_date', e.target.value)} /></div>
        <div><label style={lbl}>Batch No</label><input style={inp} value={f.batch_number} onChange={e => set('batch_number', e.target.value)} /></div>
        <div><label style={lbl}>Serial No</label><input style={inp} value={f.serial_number} onChange={e => set('serial_number', e.target.value)} /></div>
      </div>
      <div style={{ marginBottom: 12 }}>
        <label style={lbl}>BOM</label>
        <select style={inp} value={f.bom_id} onChange={e => set('bom_id', e.target.value)} disabled={order.status !== 'planned' && !!order.bom_id}>
          <option value="">— No BOM —</option>
          {boms.filter(b => b.status !== 'obsolete' || String(b.id) === String(f.bom_id)).map(b => <option key={b.id} value={b.id}>{b.product_name} v{b.version}</option>)}
        </select>
        <div style={{ fontSize: 11.5, color: '#9ca3af', marginTop: 4 }}>
          {order.status === 'planned' ? 'Changing the BOM rebuilds the pending operations from its routing.' : 'The BOM can only be changed while the order is planned.'}
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
        <div><label style={lbl}>Project</label>
          <PickList options={lookups.projects} value={f.project_id} getLabel={p => p.name || p.code}
            getSub={p => [p.code, p.customer_name].filter(Boolean).join(' · ')} placeholder="None" onChange={id => set('project_id', id || '')} /></div>
        <div><label style={lbl}>Sales Order</label>
          <PickList options={lookups.sales_orders} value={f.sales_order_id} getLabel={s => s.code || `SO ${s.id}`}
            getSub={s => [s.customer_name, s.status].filter(Boolean).join(' · ')} placeholder="None" onChange={id => set('sales_order_id', id || '')} /></div>
      </div>
      <div style={{ marginBottom: 12 }}><label style={lbl}>Customer / Reference</label><input style={inp} value={f.customer_ref} onChange={e => set('customer_ref', e.target.value)} /></div>
      <div style={{ marginBottom: 18 }}><label style={lbl}>Remarks</label><textarea rows={3} style={{ ...inp, resize: 'vertical' }} value={f.notes} onChange={e => set('notes', e.target.value)} /></div>
      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
        <button style={btnSec} onClick={onClose}>Cancel</button>
        <button style={btnPri} onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </Dialog>
  );
}

/* ── Linked records ───────────────────────────────────────────────────── */
export function OrderLinksCard({ order, setPage }) {
  const L = order.links || {};
  const go = (page) => setPage && setPage(page);
  const link = (text, page) => (
    <button onClick={() => go(page)} style={{ background: 'none', border: 'none', padding: 0, color: '#6B3FDB', fontWeight: 600, cursor: 'pointer', fontSize: 13, textAlign: 'left' }}>{text}</button>
  );
  const rows = [
    ['Product', L.product ? `${L.product.item_name}${L.product.item_code ? ` (${L.product.item_code})` : ''}` : (order.product_name ? `${order.product_name} — not linked to Item Master` : '—')],
    ['BOM', L.bom ? link(`${L.bom.bom_number || `BOM ${L.bom.id}`} · ${L.bom.product_name} v${L.bom.version}${order.bom_snapshot_at ? ' · frozen for this order' : ''}`, 'BOMCenter') : '—'],
    ['Project', L.project ? link(`${L.project.project_code ? `${L.project.project_code} · ` : ''}${L.project.project_name}`, 'Projects') : '—'],
    ['Sales Order', L.sales_order ? link(`${L.sales_order.order_number}${L.sales_order.customer_name ? ` · ${L.sales_order.customer_name}` : ''}`, 'SalesOrders') : '—'],
    ['Customer / Ref', order.customer_ref || '—'],
    ['Batch Requests', (L.batch_requests || []).length
      ? link((L.batch_requests || []).map(r => `${r.imr_no} (${r.status})`).join(', '), 'ProductionModuleRequests') : 'None'],
    ['Subcontracting', (L.subcontract_orders || []).length
      ? link((L.subcontract_orders || []).map(s => `${s.sc_number} · ${s.vendor_name || ''} (${s.status})`).join(', '), 'SubcontractOrders') : 'None'],
    ['Traceability', link('Open traceability', 'TraceabilityHub')],
  ];
  return (
    <div style={{ ...card, gridColumn: '1 / -1' }}>
      <div style={{ fontWeight: 700, fontSize: 14, color: '#374151', marginBottom: 12 }}>Linked Records</div>
      {rows.map(([k, v]) => (
        <div key={k} style={{ display: 'flex', padding: '8px 0', borderBottom: '1px solid #f9fafb' }}>
          <div style={{ width: 160, fontSize: 13, fontWeight: 600, color: '#6b7280', flexShrink: 0 }}>{k}</div>
          <div style={{ fontSize: 13, color: '#111827' }}>{v}</div>
        </div>
      ))}
    </div>
  );
}

/* ── Scrap & Rework tab ───────────────────────────────────────────────── */
const th = { padding: '9px 12px', textAlign: 'left', fontWeight: 600, color: '#6b7280', fontSize: 12, whiteSpace: 'nowrap' };
const td = { padding: '9px 12px', fontSize: 13, color: '#374151', borderTop: '1px solid #f0f0f4' };

export function ScrapReworkTab({ order, reload, toast, canEdit }) {
  const lookups = useProductionLookups();
  const [dlg, setDlg] = useState(null); // {type:'scrap'|'install'|'rework'|'retest', row}
  const [f, setF] = useState({});
  const [busy, setBusy] = useState(false);
  const scrap = order.scrap || [];
  const installs = order.installations || [];
  const rework = order.rework || [];
  const itemName = (id) => (lookups.items.find(i => String(i.id) === String(id)) || {}).item_name || (id ? `Item ${id}` : '—');
  const open = (type, row, init = {}) => { setDlg({ type, row }); setF(init); };

  const submit = async () => {
    setBusy(true);
    try {
      if (dlg.type === 'scrap') {
        if (!(parseFloat(f.quantity) > 0)) throw { response: { data: { error: 'Quantity must be more than zero' } } };
        const it = lookups.items.find(i => String(i.id) === String(f.item_id));
        await api.post(`/production/orders/${order.id}/scrap`, { quantity: parseFloat(f.quantity), reason: f.reason || '', disposition: f.disposition || 'scrap', item_id: f.item_id || null, item_name: it ? it.item_name : null });
        toast.success('Scrap recorded');
      } else if (dlg.type === 'install') {
        await api.post(`/production/orders/${order.id}/install-component`, {
          item_id: f.item_id || null, quantity: parseFloat(f.quantity), serial_number: f.serial_number || undefined,
          component_serial_number: f.component_serial_number || undefined, notes: f.notes || undefined,
        });
        toast.success('Component installed');
      } else if (dlg.type === 'rework') {
        await api.post(`/production/orders/${order.id}/rework`, {
          issue_log_id: dlg.row.issue_log_id, reason: f.reason, defect_code: f.defect_code || undefined,
          disposition: f.disposition || undefined, notes: f.notes || undefined,
          replacement_component_serial_number: f.replacement_component_serial_number || undefined,
        });
        toast.success('Rework recorded');
      } else if (dlg.type === 'retest') {
        await api.post(`/production/rework/${dlg.row.id}/retest`, { result: f.result || 'pass', reference: f.reference || undefined, notes: f.notes || undefined });
        toast.success('Retest recorded');
      }
      setDlg(null);
      reload();
    } catch (e) { toast.error(errText(e, 'Save failed')); } finally { setBusy(false); }
  };

  const section = (title, action, body) => (
    <div style={{ ...card, padding: 0, marginBottom: 18, overflow: 'hidden' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 16px' }}>
        <div style={{ fontWeight: 700, fontSize: 14, color: '#374151' }}>{title}</div>{action}
      </div>
      <div style={{ overflowX: 'auto' }}>{body}</div>
    </div>
  );
  const small = (label, onClick) => (
    <button onClick={onClick} style={{ padding: '4px 12px', background: '#ede9fe', color: '#6B3FDB', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>{label}</button>
  );
  const empty = (cols, text) => <tr><td colSpan={cols} style={{ ...td, textAlign: 'center', color: '#9ca3af' }}>{text}</td></tr>;

  return (
    <div>
      {section('Scrap', canEdit && small('+ Record scrap', () => open('scrap', null, { disposition: 'scrap' })),
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr style={{ background: '#f9fafb' }}>{['Date', 'Item', 'Qty', 'Reason', 'Disposition', 'By'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
          <tbody>{scrap.length ? scrap.map(s => (
            <tr key={s.id}><td style={td}>{fmtDate(s.scrapped_at)}</td><td style={td}>{s.item_name || s.product_name || '—'}</td>
              <td style={td}>{s.quantity} {s.unit || ''}</td><td style={td}>{s.reason || '—'}</td><td style={td}>{s.disposition}</td><td style={td}>{s.scrapped_by_name || '—'}</td></tr>
          )) : empty(6, 'No scrap recorded.')}</tbody>
        </table>)}

      {section('Installed Components', canEdit && ['released', 'in_progress', 'on_hold'].includes(order.status) && small('+ Install component', () => open('install', null, { quantity: 1 })),
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr style={{ background: '#f9fafb' }}>{['Installed', 'Item', 'Qty', 'Station', 'Status', 'By', ''].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
          <tbody>{installs.length ? installs.map(c => (
            <tr key={c.id}><td style={td}>{fmtDate(c.installed_at || c.created_at)}</td><td style={td}>{itemName(c.item_id)}</td>
              <td style={td}>{c.quantity} {c.unit || ''}</td><td style={td}>{c.station_code || '—'}</td><td style={td}>{c.status || '—'}</td>
              <td style={td}>{c.installed_by_name || '—'}</td>
              <td style={td}>{canEdit && c.issue_log_id && c.status !== 'removed' && small('Rework', () => open('rework', c, { disposition: 'scrap' }))}</td></tr>
          )) : empty(7, 'No components installed against this order yet.')}</tbody>
        </table>)}

      {section('Rework', null,
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr style={{ background: '#f9fafb' }}>{['Removed', 'Reason', 'Defect', 'Disposition', 'Retest', 'Status', ''].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
          <tbody>{rework.length ? rework.map(r => (
            <tr key={r.id}><td style={td}>{fmtDate(r.removed_at || r.created_at)}</td><td style={td}>{r.reason || '—'}</td>
              <td style={td}>{r.defect_code || '—'}</td><td style={td}>{r.disposition || '—'}</td>
              <td style={td}>{r.retest_result || 'pending'}</td><td style={td}>{r.status || '—'}</td>
              <td style={td}>{canEdit && r.retest_result !== 'pass' && small('Record retest', () => open('retest', r, { result: 'pass' }))}</td></tr>
          )) : empty(7, 'No rework. Use "Rework" on an installed component to record one.')}</tbody>
        </table>)}

      {dlg && (
        <Dialog onClose={() => setDlg(null)} title={{ scrap: 'Record Scrap', install: 'Install Component', rework: 'Rework Component', retest: 'Record Retest' }[dlg.type]}>
          {(dlg.type === 'scrap' || dlg.type === 'install') && (
            <div style={{ marginBottom: 12 }}>
              <label style={lbl}>{dlg.type === 'install' ? 'Component *' : 'Item (blank = the product)'}</label>
              <PickList options={lookups.items} value={f.item_id} getLabel={itemLabel} getSub={itemSub} placeholder="Pick an item…"
                onChange={id => setF(p => ({ ...p, item_id: id || '' }))} />
            </div>
          )}
          {(dlg.type === 'scrap' || dlg.type === 'install') && (
            <div style={{ marginBottom: 12 }}><label style={lbl}>Quantity *</label>
              <input type="number" min="0" step="any" style={inp} value={f.quantity ?? ''} onChange={e => setF(p => ({ ...p, quantity: e.target.value }))} /></div>
          )}
          {dlg.type === 'install' && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
              <div><label style={lbl}>Panel Serial</label><input style={inp} value={f.serial_number || ''} onChange={e => setF(p => ({ ...p, serial_number: e.target.value }))} /></div>
              <div><label style={lbl}>Component Serial</label><input style={inp} value={f.component_serial_number || ''} onChange={e => setF(p => ({ ...p, component_serial_number: e.target.value }))} /></div>
            </div>
          )}
          {(dlg.type === 'scrap' || dlg.type === 'rework') && (
            <div style={{ marginBottom: 12 }}><label style={lbl}>Reason{dlg.type === 'rework' ? ' *' : ''}</label>
              <input style={inp} value={f.reason || ''} onChange={e => setF(p => ({ ...p, reason: e.target.value }))} /></div>
          )}
          {dlg.type === 'scrap' && (
            <div style={{ marginBottom: 12 }}><label style={lbl}>Disposition</label>
              <select style={inp} value={f.disposition} onChange={e => setF(p => ({ ...p, disposition: e.target.value }))}>
                {['scrap', 'rework', 'quarantine', 'return_to_vendor'].map(d => <option key={d} value={d}>{d.replace(/_/g, ' ')}</option>)}
              </select></div>
          )}
          {dlg.type === 'rework' && (<>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
              <div><label style={lbl}>Defect Code</label><input style={inp} value={f.defect_code || ''} onChange={e => setF(p => ({ ...p, defect_code: e.target.value }))} /></div>
              <div><label style={lbl}>Removed part goes to</label>
                <select style={inp} value={f.disposition} onChange={e => setF(p => ({ ...p, disposition: e.target.value }))}>
                  {['scrap', 'return_to_vendor', 'requarantine', 'reuse'].map(d => <option key={d} value={d}>{d.replace(/_/g, ' ')}</option>)}
                </select></div>
            </div>
            <div style={{ marginBottom: 12 }}><label style={lbl}>Replacement Component Serial</label>
              <input style={inp} value={f.replacement_component_serial_number || ''} onChange={e => setF(p => ({ ...p, replacement_component_serial_number: e.target.value }))} /></div>
          </>)}
          {dlg.type === 'retest' && (<>
            <div style={{ marginBottom: 12 }}><label style={lbl}>Result</label>
              <select style={inp} value={f.result} onChange={e => setF(p => ({ ...p, result: e.target.value }))}>
                {['pass', 'fail', 'pending'].map(r => <option key={r}>{r}</option>)}
              </select></div>
            <div style={{ marginBottom: 12 }}><label style={lbl}>Test Reference</label>
              <input style={inp} value={f.reference || ''} onChange={e => setF(p => ({ ...p, reference: e.target.value }))} placeholder="e.g. test run no" /></div>
          </>)}
          {dlg.type !== 'scrap' && (
            <div style={{ marginBottom: 16 }}><label style={lbl}>Notes</label>
              <textarea rows={2} style={{ ...inp, resize: 'vertical' }} value={f.notes || ''} onChange={e => setF(p => ({ ...p, notes: e.target.value }))} /></div>
          )}
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button style={btnSec} onClick={() => setDlg(null)}>Cancel</button>
            <button style={btnPri} disabled={busy || (dlg.type === 'install' && !f.item_id) || (dlg.type === 'rework' && !String(f.reason || '').trim())} onClick={submit}>{busy ? 'Saving…' : 'Save'}</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
