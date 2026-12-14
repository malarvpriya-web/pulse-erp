// frontend/src/features/inventory/pages/StockTransfers.jsx
//
// Store-to-store transfers — Inventory → Stock Control → Transfers.
//
// Moved here 10 Dec 26 from Insights → Inventory Intel, where the only place to
// move stock between stores was hidden behind a reporting tab. Lifecycle:
//
//   Draft ──Dispatch──▶ In transit ──Receive──▶ Received
//     └──Cancel            └──Cancel (stock goes back to the source store)
//
// Dispatch takes the stock out of the source store at its cost; Receive puts
// it into the destination at the same cost, so value travels with the goods.
// While in transit the stock is in neither store — Planning → Inventory Health
// → In transit lists it. The source store's people dispatch and cancel; the
// destination store's people receive.
import { useEffect, useState } from 'react';
import { ArrowRightLeft, Plus, Trash2 } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import { fmtDate } from '@/utils/dateFormatter';
import { PageHero, PageShell } from '@/components/pulse-ui';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import ListFilters, { useListFilters } from '@/features/procurement/components/ListFilters';
import { KPI, Panel, Pill, DataTable, useFetch, card, input, INK, MUT, fmt, inr } from '@/features/_shared/scmKit';

const STATUS_TONE = { draft: 'calm', 'in-transit': 'warn', received: 'ok', cancelled: 'bad' };
const STATUS_LABEL = { draft: 'Draft', 'in-transit': 'In transit', received: 'Received', cancelled: 'Cancelled' };
const EMPTY = { from_warehouse_id: '', to_warehouse_id: '', transfer_date: '', notes: '', lines: [{ item_id: '', qty: '' }] };

export default function StockTransfers() {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const list = useFetch('/inventory/warehouse-transfers');
  const [allStores, setAllStores] = useState([]);
  const [items, setItems] = useState([]);
  const [form, setForm] = useState(null);          // null = closed
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(null);
  const [confirm, setConfirm] = useState(null);    // { action, row }

  useEffect(() => {
    api.get('/inventory/warehouses', { params: { scope: 'all' } })
      .then(r => setAllStores(Array.isArray(r.data) ? r.data : [])).catch(() => {});
    api.get('/inventory/items')
      .then(r => setItems(Array.isArray(r.data) ? r.data : (r.data?.items || []))).catch(() => {});
  }, []);

  const myStores = allStores.filter(s => s.can_operate !== false);
  const canWork = (id) => myStores.some(s => String(s.id) === String(id));
  const rows = Array.isArray(list.data) ? list.data : [];

  const f = useListFilters(rows, {
    search: r => [r.transfer_number, r.from_warehouse, r.to_warehouse, r.notes,
                  ...(r.lines || []).flatMap(l => [l.item_code, l.item_name])],
    selects: [
      { key: 'status', label: 'Status', plural: 'statuses', get: r => r.status, labelOf: v => STATUS_LABEL[v] || v },
      { key: 'from', label: 'From store', plural: 'source stores', get: r => r.from_warehouse },
      { key: 'to', label: 'To store', plural: 'destination stores', get: r => r.to_warehouse },
    ],
    date: r => r.transfer_date,
  });

  const valueOf = (r) => (r.lines || []).reduce((s, l) => s + Number(l.qty || 0) * Number(l.unit_cost || 0), 0);
  const count = (st) => rows.filter(r => r.status === st).length;
  const inTransitValue = rows.filter(r => r.status === 'in-transit').reduce((s, r) => s + valueOf(r), 0);

  const setLine = (i, patch) => setForm(p => ({ ...p, lines: p.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) }));

  const create = async (e) => {
    e.preventDefault();
    const lines = form.lines.filter(l => l.item_id && Number(l.qty) > 0).map(l => ({ item_id: Number(l.item_id), qty: Number(l.qty) }));
    if (!form.from_warehouse_id || !form.to_warehouse_id) return toast.error('Pick both stores');
    if (form.from_warehouse_id === form.to_warehouse_id) return toast.error('Pick two different stores');
    if (!lines.length) return toast.error('Add at least one item with a quantity');
    setSaving(true);
    try {
      await api.post('/inventory/warehouse-transfers', {
        from_warehouse_id: form.from_warehouse_id, to_warehouse_id: form.to_warehouse_id,
        transfer_date: form.transfer_date || undefined, notes: form.notes || undefined, items: lines,
      });
      toast.success('Transfer created as draft — dispatch it when the goods leave');
      setForm(null);
      list.refetch();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not create the transfer');
    } finally { setSaving(false); }
  };

  const act = async (action, row) => {
    setConfirm(null);
    setBusy(row.id);
    try {
      await api.put(`/inventory/warehouse-transfers/${row.id}/${action}`, {});
      toast.success({ dispatch: 'Dispatched — stock is now in transit', receive: 'Received into the destination store', cancel: 'Transfer cancelled' }[action]);
      list.refetch();
    } catch (err) {
      toast.error(err?.response?.data?.error || `Could not ${action} the transfer`);
    } finally { setBusy(null); }
  };

  const linkBtn = (color) => ({ background: 'none', border: 'none', cursor: 'pointer', color, fontWeight: 600, fontSize: 12, padding: 0, marginRight: 12 });

  return (
    <PageShell dock={
      <PageHero icon={ArrowRightLeft} eyebrow="Inventory" title="Store Transfers"
        subtitle="Move stock between stores — dispatch from one, receive into the other" />
    }>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
        <KPI label="Drafts" value={fmt(count('draft'))} />
        <KPI label="In transit" value={fmt(count('in-transit'))} tint="#b45309" hint={inr(inTransitValue)} />
        <KPI label="Received" value={fmt(count('received'))} tint="#15803d" />
        <KPI label="Cancelled" value={fmt(count('cancelled'))} tint="#6b7280" />
      </div>

      <ListFilters f={f} placeholder="Search transfer, store or item…">
        {!readOnly && myStores.length > 0 && (
          <button type="button" className="pulse-btn-primary" onClick={() => setForm(EMPTY)}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Plus size={14} /> New transfer
          </button>
        )}
      </ListFilters>

      <Panel loading={list.loading} error={list.error} empty={!f.rows.length}
        emptyHint={rows.length ? 'No transfer matches the filters.' : 'No transfers yet. Use New transfer to move stock between stores.'}>
        <DataTable rows={f.rows} keyOf={r => r.id} columns={[
          { key: 'transfer_number', label: 'Transfer', render: r => (
            <div><div style={{ fontWeight: 700 }}>{r.transfer_number}</div>
              <div style={{ fontSize: 11, color: MUT }}>{r.transfer_date ? fmtDate(r.transfer_date) : '—'}</div></div>) },
          { key: 'route', label: 'From → To', render: r => <span>{r.from_warehouse || '—'} → {r.to_warehouse || '—'}</span> },
          { key: 'lines', label: 'Items', render: r => (
            <div style={{ fontSize: 12 }}>
              {(r.lines || []).map((l, i) => (
                <div key={i}>{l.item_code || `#${l.item_id}`} · {fmt(l.qty, 2)} {l.uom || ''}</div>
              ))}
            </div>) },
          { key: 'value', label: 'Value', align: 'right', render: r => (valueOf(r) ? inr(valueOf(r)) : '—') },
          { key: 'status', label: 'Status', render: r => <Pill tone={STATUS_TONE[r.status] || 'calm'}>{STATUS_LABEL[r.status] || r.status}</Pill> },
          { key: 'received_date', label: 'Received', render: r => (r.received_date ? fmtDate(r.received_date) : '—') },
          { key: 'actions', label: '', render: r => readOnly ? null : (
            <div style={{ whiteSpace: 'nowrap' }}>
              {r.status === 'draft' && canWork(r.from_warehouse_id) && (
                <button type="button" disabled={busy === r.id} style={linkBtn('#6B3FDB')} onClick={() => setConfirm({ action: 'dispatch', row: r })}>Dispatch</button>
              )}
              {r.status === 'in-transit' && canWork(r.to_warehouse_id) && (
                <button type="button" disabled={busy === r.id} style={linkBtn('#15803d')} onClick={() => setConfirm({ action: 'receive', row: r })}>Receive</button>
              )}
              {['draft', 'in-transit'].includes(r.status) && canWork(r.from_warehouse_id) && (
                <button type="button" disabled={busy === r.id} style={linkBtn('#dc2626')} onClick={() => setConfirm({ action: 'cancel', row: r })}>Cancel</button>
              )}
            </div>) },
        ]} />
      </Panel>

      {form && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <form onSubmit={create} style={{ ...card, width: '100%', maxWidth: 640, maxHeight: '90vh', overflowY: 'auto' }}>
            <h3 style={{ margin: '0 0 14px', color: '#4c1d95', fontSize: 16 }}>New store transfer</h3>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <label style={{ fontSize: 12, color: MUT }}>From store *
                <select value={form.from_warehouse_id} onChange={e => setForm(p => ({ ...p, from_warehouse_id: e.target.value }))} style={{ ...input, display: 'block', width: '100%', marginTop: 3 }} required>
                  <option value="">Select…</option>
                  {myStores.map(s => <option key={s.id} value={s.id}>{s.warehouse_name || s.name}</option>)}
                </select>
              </label>
              <label style={{ fontSize: 12, color: MUT }}>To store *
                <select value={form.to_warehouse_id} onChange={e => setForm(p => ({ ...p, to_warehouse_id: e.target.value }))} style={{ ...input, display: 'block', width: '100%', marginTop: 3 }} required>
                  <option value="">Select…</option>
                  {allStores.filter(s => String(s.id) !== String(form.from_warehouse_id))
                    .map(s => <option key={s.id} value={s.id}>{s.warehouse_name || s.name}{s.department_name ? ` (${s.department_name})` : ''}</option>)}
                </select>
              </label>
              <label style={{ fontSize: 12, color: MUT }}>Date
                <input type="date" value={form.transfer_date} onChange={e => setForm(p => ({ ...p, transfer_date: e.target.value }))} style={{ ...input, display: 'block', width: '100%', marginTop: 3 }} />
              </label>
              <label style={{ fontSize: 12, color: MUT }}>Notes
                <input value={form.notes} onChange={e => setForm(p => ({ ...p, notes: e.target.value }))} placeholder="Reason / requested by" style={{ ...input, display: 'block', width: '100%', marginTop: 3 }} />
              </label>
            </div>

            <div style={{ fontSize: 12, fontWeight: 700, color: INK, margin: '16px 0 6px' }}>Items</div>
            {form.lines.map((l, i) => (
              <div key={i} style={{ display: 'grid', gridTemplateColumns: '1fr 120px 32px', gap: 8, marginBottom: 6 }}>
                <select aria-label="Item" value={l.item_id} onChange={e => setLine(i, { item_id: e.target.value })} style={input}>
                  <option value="">Select item…</option>
                  {items.map(it => <option key={it.id} value={it.id}>{it.item_code} — {it.item_name}</option>)}
                </select>
                <input aria-label="Quantity" type="number" min="0" step="any" value={l.qty} onChange={e => setLine(i, { qty: e.target.value })} placeholder="Qty" style={input} />
                <button type="button" aria-label="Remove line" disabled={form.lines.length === 1}
                  onClick={() => setForm(p => ({ ...p, lines: p.lines.filter((_, j) => j !== i) }))}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626' }}><Trash2 size={15} /></button>
              </div>
            ))}
            <button type="button" className="pulse-btn-secondary" onClick={() => setForm(p => ({ ...p, lines: [...p.lines, { item_id: '', qty: '' }] }))}>+ Add item</button>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 18 }}>
              <button type="button" className="pulse-btn-secondary" onClick={() => setForm(null)}>Cancel</button>
              <button type="submit" className="pulse-btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Create draft'}</button>
            </div>
          </form>
        </div>
      )}

      <ConfirmDialog
        open={!!confirm}
        title={confirm ? `${confirm.action[0].toUpperCase()}${confirm.action.slice(1)} ${confirm.row.transfer_number}?` : ''}
        message={confirm?.action === 'dispatch' ? `Stock leaves ${confirm.row.from_warehouse} now and stays in transit until ${confirm.row.to_warehouse} receives it.`
          : confirm?.action === 'receive' ? `Stock is added to ${confirm.row.to_warehouse} at the cost it left with.`
          : confirm?.row?.status === 'in-transit' ? `The stock goes back into ${confirm.row.from_warehouse}.` : 'The draft is closed. No stock has moved.'}
        confirmLabel={confirm ? `${confirm.action[0].toUpperCase()}${confirm.action.slice(1)}` : 'OK'}
        variant={confirm?.action === 'cancel' ? 'danger' : undefined}
        onConfirm={() => act(confirm.action, confirm.row)}
        onCancel={() => setConfirm(null)}
      />
    </PageShell>
  );
}
