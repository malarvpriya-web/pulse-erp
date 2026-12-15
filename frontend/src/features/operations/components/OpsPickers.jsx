/**
 * Pickers for the Operations / Post-Delivery forms (15 Dec 26).
 *
 * Every form here used to ask for a typed "Project ID", "Sales Order ID" or a
 * free-text customer name, so links were wrong or missing. These dropdowns
 * open their list on click (owner rule) and read one endpoint:
 * GET /operations/pick-lists?types=projects,sales_orders,customers,…
 *
 *   const lists = usePickLists('projects,sales_orders,customers');
 *   <PickSelect lists={lists} type="projects" value={f.project_id} onChange={v => …} />
 *
 * `onChange` gets the id (or '' for none) and the picked row, so a form can
 * fill related fields (order → its project and customer).
 */
import { useEffect, useState } from 'react';
import api from '@/services/api/client';

const cache = new Map();   // types → promise, shared across forms on the page

export function usePickLists(types) {
  const [lists, setLists] = useState({});
  useEffect(() => {
    let cancelled = false;
    if (!cache.has(types)) {
      cache.set(types, api.get('/operations/pick-lists', { params: { types } })
        .then(r => r.data || {})
        .catch(() => { cache.delete(types); return {}; }));
    }
    cache.get(types).then(d => { if (!cancelled) setLists(d); });
    return () => { cancelled = true; };
  }, [types]);
  return lists;
}

/** Forget the cached lists (after creating a record that should now appear). */
export const refreshPickLists = () => cache.clear();

const LABEL = {
  projects:     r => `${r.code} — ${r.name}${r.customer_name ? ` (${r.customer_name})` : ''}`,
  sales_orders: r => `${r.code} — ${r.name || 'no customer'} · ${r.status}`,
  customers:    r => r.name,
  engineers:    r => `${r.name}${r.department ? ` · ${r.department}` : ''}`,
  lifecycles:   r => `${r.code} — ${r.name || ''} · ${r.current_stage}`,
  equipment:    r => `${r.name}${r.serial_number ? ` · S/N ${r.serial_number}` : ''}`,
  warranties:   r => `${r.code} — ${r.name || ''}${r.serial_number ? ` · S/N ${r.serial_number}` : ''}`,
};
const NONE = {
  projects: 'No project', sales_orders: 'No sales order', customers: 'Choose a customer',
  engineers: 'Not assigned', lifecycles: 'No lifecycle', equipment: 'No machine', warranties: 'Choose a warranty',
};

export function PickSelect({ lists, type, value, onChange, style, disabled, required, placeholder, filter, id }) {
  const rows = (lists?.[type] || []).filter(r => !filter || filter(r));
  const has = value != null && value !== '' && rows.some(r => String(r.id) === String(value));
  return (
    <select id={id} value={value ?? ''} disabled={disabled} required={required}
      onChange={e => onChange(e.target.value, rows.find(r => String(r.id) === e.target.value) || null)}
      style={style}>
      <option value="">{placeholder || NONE[type] || 'None'}</option>
      {/* A saved link outside the list (closed order, other filter) still shows. */}
      {!has && value != null && value !== '' && <option value={value}>#{value}</option>}
      {rows.map(r => <option key={r.id} value={r.id}>{(LABEL[type] || (x => x.name))(r)}</option>)}
    </select>
  );
}
