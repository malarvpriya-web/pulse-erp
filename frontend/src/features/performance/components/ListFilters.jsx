/**
 * ListFilters — the one filter bar for Performance lists (2026-11-26).
 *
 * Owner: "many pages I can see no filters". Every list in the module now has
 * the same bar: a search box, any number of dropdowns, how many rows match,
 * and Clear. It holds no state — the page owns the values and does the
 * filtering (use `matchesSearch` for the text part).
 *
 *   <ListFilters search={q} onSearch={setQ} placeholder="Search employee…"
 *     selects={[{ key: 'status', label: 'Status', value: status, onChange: setStatus,
 *                 options: [{ value: 'submitted', label: 'Submitted' }] }]}
 *     shown={rows.length} total={all.length} onClear={clear} />
 *
 * A dropdown's "All …" entry (value '') is added automatically.
 */
import { Search, X } from 'lucide-react';

const field = {
  padding: '7px 10px', border: '1px solid var(--color-border-tertiary, #e5e7eb)', borderRadius: 8,
  fontSize: 13, background: 'var(--color-background, #fff)', color: 'var(--color-text-primary, #111827)',
};

export default function ListFilters({
  search, onSearch, placeholder = 'Search…', selects = [], shown, total, onClear, noun = 'record', children,
}) {
  const active = (search ? 1 : 0) + selects.filter((s) => s.value !== '' && s.value != null).length;
  return (
    <div role="group" aria-label="Filters"
      style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', margin: '0 0 14px' }}>
      {onSearch && (
        <div style={{ position: 'relative', flex: '1 1 220px', maxWidth: 360 }}>
          <Search size={14} aria-hidden="true"
            style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: '#9ca3af' }} />
          <input type="search" value={search} onChange={(e) => onSearch(e.target.value)} placeholder={placeholder}
            aria-label={placeholder} style={{ ...field, width: '100%', paddingLeft: 30, boxSizing: 'border-box' }} />
        </div>
      )}
      {selects.map((s) => (
        <select key={s.key} value={s.value ?? ''} onChange={(e) => s.onChange(e.target.value)} aria-label={s.label}
          style={{ ...field, minWidth: s.width || 140 }}>
          <option value="">{s.allLabel || `All ${s.label.toLowerCase()}`}</option>
          {s.options.map((o) => (
            <option key={String(o.value)} value={o.value}>{o.label}</option>
          ))}
        </select>
      ))}
      {children}
      {total != null && (
        <span style={{ fontSize: 12, color: '#6b7280', whiteSpace: 'nowrap' }}>
          {shown === total ? `${total} ${noun}${total === 1 ? '' : 's'}` : `${shown} of ${total} ${noun}${total === 1 ? '' : 's'}`}
        </span>
      )}
      {onClear && active > 0 && (
        <button type="button" onClick={onClear}
          style={{ ...field, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4, color: '#6b7280' }}>
          <X size={13} /> Clear
        </button>
      )}
    </div>
  );
}

/** True when every word of `q` appears in one of `values` (case-insensitive). */
export function matchesSearch(q, ...values) {
  const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = values.filter((v) => v != null).join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Distinct, sorted dropdown options from a list of rows. */
export function optionsFrom(rows, pick, label = (v) => v) {
  return [...new Set(rows.map(pick).filter((v) => v != null && v !== ''))]
    .sort((a, b) => String(a).localeCompare(String(b)))
    .map((v) => ({ value: String(v), label: label(v) }));
}

/** A date as DD Mon YY (house standard). The date part is read as text: new Date('Y-M-D') is UTC midnight. */
export function fmtDate(v) {
  if (!v) return '—';
  const [y, m, d] = String(v).slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return String(v);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'UTC' });
}

/** The error text a Pulse API sent, else the fallback. */
export const apiError = (e, fallback) => e?.response?.data?.error || e?.response?.data?.message || fallback || e?.message || 'Something went wrong';

/** 'half_yearly' → 'Half yearly'. */
export const humanize = (v) => {
  const s = String(v || '').replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
};
