import { useMemo, useState } from 'react';
import { Search, X } from 'lucide-react';

/**
 * One filter bar for every Procurement list (10 Dec 26 audit: Savings, Supplier
 * Returns, Local Purchases, Quality Inspection, Supplier Development, Rate
 * Contracts… had no search or status filter at all).
 *
 *   const f = useListFilters(rows, {
 *     search: r => [r.number, r.vendor_name],          // text the search box looks in
 *     selects: [{ key: 'status', label: 'Status', get: r => r.status, options: [...] }],
 *     date: r => r.created_at,                          // optional From / To range
 *   });
 *   <ListFilters f={f} />   …   f.rows.map(…)
 *
 * Options may be given, or are derived from the data (distinct values).
 */
export function useListFilters(rows, { search, selects = [], date } = {}) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState({});
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const list = Array.isArray(rows) ? rows : [];

  const options = useMemo(() => Object.fromEntries(selects.map(s => {
    if (s.options) return [s.key, s.options];
    const seen = new Map();
    for (const r of list) {
      const v = s.get(r);
      if (v !== null && v !== undefined && v !== '' && !seen.has(String(v))) seen.set(String(v), s.labelOf ? s.labelOf(v, r) : String(v));
    }
    return [s.key, [...seen].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label))];
  })), [list, selects]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return list.filter(r => {
      if (needle && search) {
        const hay = search(r).filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      for (const s of selects) {
        const want = sel[s.key];
        if (want && String(s.get(r) ?? '') !== want) return false;
      }
      if (date && (from || to)) {
        const d = date(r);
        const day = d ? String(d).slice(0, 10) : '';
        if (!day) return false;
        if (from && day < from) return false;
        if (to && day > to) return false;
      }
      return true;
    });
  }, [list, q, sel, from, to, search, selects, date]);

  const active = (q ? 1 : 0) + Object.values(sel).filter(Boolean).length + (from ? 1 : 0) + (to ? 1 : 0);
  return {
    rows: filtered, total: list.length, q, setQ, sel, setSel: (k, v) => setSel(p => ({ ...p, [k]: v })),
    from, setFrom, to, setTo, options, selects, hasSearch: !!search, hasDate: !!date, active,
    reset: () => { setQ(''); setSel({}); setFrom(''); setTo(''); },
  };
}

const box = { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', margin: '0 0 12px' };
const input = { padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, background: '#fff' };

export default function ListFilters({ f, placeholder = 'Search…', children }) {
  return (
    <div style={box} role="search">
      {f.hasSearch && (
        <div style={{ position: 'relative' }}>
          <Search size={14} style={{ position: 'absolute', left: 9, top: 9, color: '#9ca3af' }} />
          <input aria-label="Search" value={f.q} onChange={e => f.setQ(e.target.value)} placeholder={placeholder}
            style={{ ...input, paddingLeft: 28, width: 240 }} />
        </div>
      )}
      {f.selects.map(s => (
        <select key={s.key} aria-label={s.label} value={f.sel[s.key] || ''} onChange={e => f.setSel(s.key, e.target.value)} style={input}>
          <option value="">All {s.plural || `${s.label.toLowerCase()}s`}</option>
          {(f.options[s.key] || []).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      ))}
      {f.hasDate && (
        <>
          <label style={{ fontSize: 12, color: '#6b7280' }}>From <input type="date" value={f.from} onChange={e => f.setFrom(e.target.value)} style={input} /></label>
          <label style={{ fontSize: 12, color: '#6b7280' }}>To <input type="date" value={f.to} onChange={e => f.setTo(e.target.value)} style={input} /></label>
        </>
      )}
      {children}
      {f.active > 0 && (
        <button type="button" className="pulse-btn-secondary" onClick={f.reset} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <X size={13} /> Clear ({f.active})
        </button>
      )}
      <span style={{ marginLeft: 'auto', fontSize: 12, color: '#6b7280' }}>
        {f.rows.length === f.total ? `${f.total} record${f.total === 1 ? '' : 's'}` : `${f.rows.length} of ${f.total}`}
      </span>
    </div>
  );
}
