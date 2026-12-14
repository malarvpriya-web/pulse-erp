import { useEffect, useMemo, useRef, useState } from 'react';
import api from '@/services/api/client';

/**
 * A browsable picker: click opens the whole list, typing narrows it. Re-opening
 * with a value already picked shows the whole list again (Pulse picker rule).
 *
 *   <PickList options={items} value={form.product_id}
 *     getKey={i => i.id} getLabel={i => i.item_name} getSub={i => i.item_code}
 *     onChange={(id, row) => …} placeholder="Pick an item…" allowClear />
 *
 * `freeText` lets the user keep a typed value that is not in the list
 * (onChange(null, null, text)) — used where a link is optional.
 */
export default function PickList({
  options = [], value, onChange, getKey = o => o.id, getLabel = o => o.name, getSub,
  placeholder = 'Pick…', allowClear = true, freeText = false, textValue = '', disabled = false,
  style,
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [typed, setTyped] = useState(false);
  const box = useRef(null);
  const picked = options.find(o => String(getKey(o)) === String(value ?? '')) || null;
  const shown = picked ? getLabel(picked) : (freeText ? textValue : '');

  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (box.current && !box.current.contains(e.target)) { setOpen(false); setTyped(false); } };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const list = useMemo(() => {
    const needle = typed ? q.trim().toLowerCase() : '';
    const rows = needle
      ? options.filter(o => `${getLabel(o)} ${getSub ? getSub(o) || '' : ''}`.toLowerCase().includes(needle))
      : options;
    return rows.slice(0, 300);
  }, [options, q, typed, getLabel, getSub]);

  return (
    <div ref={box} style={{ position: 'relative', ...style }}>
      <input
        disabled={disabled}
        value={open && typed ? q : shown}
        placeholder={placeholder}
        onFocus={() => { setOpen(true); setTyped(false); setQ(''); }}
        onClick={() => setOpen(true)}
        onChange={e => {
          setQ(e.target.value); setTyped(true); setOpen(true);
          if (freeText) onChange(null, null, e.target.value);
        }}
        onKeyDown={e => { if (e.key === 'Escape') { setOpen(false); setTyped(false); } }}
        style={{ width: '100%', padding: '8px 28px 8px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, boxSizing: 'border-box', background: disabled ? '#f9fafb' : '#fff' }}
      />
      {allowClear && (picked || (freeText && textValue)) && !disabled && (
        <button type="button" aria-label="Clear" onMouseDown={e => { e.preventDefault(); onChange(null, null, ''); setOpen(false); }}
          style={{ position: 'absolute', right: 6, top: 6, border: 'none', background: 'none', color: '#9ca3af', cursor: 'pointer', fontSize: 15 }}>×</button>
      )}
      {open && !disabled && (
        <div role="listbox" style={{ position: 'absolute', zIndex: 3000, left: 0, right: 0, top: '100%', marginTop: 4, maxHeight: 260, overflowY: 'auto', background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, boxShadow: '0 10px 30px rgba(0,0,0,.12)' }}>
          {list.length === 0 && (
            <div style={{ padding: '10px 12px', fontSize: 12.5, color: '#9ca3af' }}>
              {options.length === 0 ? 'Nothing to pick yet.' : (freeText ? 'No match — the typed text will be kept.' : 'No match.')}
            </div>
          )}
          {list.map(o => {
            const k = getKey(o);
            const sel = String(k) === String(value ?? '');
            const sub = getSub ? getSub(o) : '';
            return (
              <div key={k} role="option" aria-selected={sel}
                onMouseDown={e => { e.preventDefault(); onChange(k, o, getLabel(o)); setOpen(false); setTyped(false); }}
                style={{ padding: '7px 12px', fontSize: 13, cursor: 'pointer', background: sel ? '#f5f3ff' : '#fff', borderBottom: '1px solid #f6f6f9' }}
                onMouseEnter={e => { e.currentTarget.style.background = '#f5f3ff'; }}
                onMouseLeave={e => { e.currentTarget.style.background = sel ? '#f5f3ff' : '#fff'; }}>
                <div style={{ color: '#111827', fontWeight: sel ? 600 : 400 }}>{getLabel(o)}</div>
                {sub ? <div style={{ fontSize: 11.5, color: '#9ca3af' }}>{sub}</div> : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Cached loader for GET /bom/lookups — one request per page visit. */
let cache = null;
let cacheAt = 0;
export function useProductionLookups() {
  const [data, setData] = useState(cache || { items: [], projects: [], sales_orders: [] });
  useEffect(() => {
    if (cache && Date.now() - cacheAt < 60_000) return;
    let live = true;
    api.get('/bom/lookups').then(r => {
      cache = { items: [], projects: [], sales_orders: [], ...(r.data || {}) };
      cacheAt = Date.now();
      if (live) setData(cache);
    }).catch(() => {});
    return () => { live = false; };
  }, []);
  return data;
}
export const itemLabel = i => i.item_name || i.item_code || `Item ${i.id}`;
export const itemSub = i => [i.item_code, i.unit_of_measure, i.current_stock != null ? `stock ${Number(i.current_stock).toLocaleString('en-IN')}` : ''].filter(Boolean).join(' · ');
