/**
 * RecordDialog — open any list row and see the whole record (2026-11-26).
 *
 * Leave, Performance and Travel lists showed a row but clicking it did
 * nothing. Every list row now opens this centered dialog (no side drawers —
 * owner rule 2026-11-17).
 *
 *   <tr {...rowOpen(() => setOpenRow(r))}> … </tr>
 *   {openRow && <RecordDialog title="…" record={openRow} onClose={() => setOpenRow(null)} />}
 *
 * `fields` = [[label, value], …] to choose what is shown; leave it out and
 * every readable column of `record` is listed (ids and system columns
 * skipped, dates / money / yes-no formatted). `children` go under the fields
 * (history, line items…); `actions` go in the footer.
 */
import { useEffect } from 'react';
import { X } from 'lucide-react';
import './pulse-ui.css';

const fmtD = v => {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  const hasTime = /T\d{2}:\d{2}/.test(String(v)) && !/T00:00:00(\.000)?Z?$/.test(String(v));
  const day = d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
  return hasTime ? `${day}, ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : day;
};

const SKIP = /^(id|uuid|company_id|tenant_id|password.*|.*_hash|.*token.*|deleted_at|is_deleted|search_vector|row_num|total_count|__.*)$/i;
const MONEY = /(amount|cost|price|fare|salary|ctc|budget|paid|payable|advance|balance_due|spent|spend|estimated|limit|allowance|fee)s?$/i;

export const humanize = k => String(k)
  .replace(/_id$/i, '')
  .replace(/_/g, ' ')
  .replace(/\b(pct)\b/i, '%')
  .replace(/^./, c => c.toUpperCase());

/** Format one value for display; returns null when there is nothing to show. */
export function fmtValue(key, v) {
  if (v == null || v === '') return null;
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (Array.isArray(v)) {
    if (!v.length) return null;
    return v.every(x => x == null || typeof x !== 'object') ? v.join(', ') : `${v.length} item${v.length !== 1 ? 's' : ''}`;
  }
  if (typeof v === 'object') return null;
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}([T ]|$)/.test(s)) return fmtD(s);
  if (MONEY.test(key) && s !== '' && !Number.isNaN(Number(s))) {
    return `₹${Number(s).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  }
  return s;
}

/** Every readable column of a row, as [label, value] pairs. */
export function autoFields(record) {
  if (!record || typeof record !== 'object') return [];
  const keys = Object.keys(record);
  const out = [];
  for (const k of keys) {
    if (SKIP.test(k)) continue;
    // Raw ids (employee_id, review_id…) mean nothing to a reader — the row carries the names.
    if (/(^|_)id$/i.test(k) || /^(created_by|updated_by|modified_by)$/.test(k)) continue;
    if (/(picture|photo|avatar|_url|_path|_json)$/i.test(k)) continue;
    const v = fmtValue(k, record[k]);
    if (v == null) continue;
    out.push([humanize(k), v]);
  }
  return out;
}

/**
 * Props that make a table row (or card) open on click / Enter. Clicks on a
 * button, link, input or anything marked data-no-open inside the row keep
 * doing their own job and do NOT open the record.
 */
export function rowOpen(onOpen, extraStyle, extraClass) {
  // The row itself has role="button" — only a control INSIDE it counts.
  const skip = e => {
    const hit = e.target.closest?.('button, a, input, select, textarea, label, [role="button"], [data-no-open]');
    return !!hit && hit !== e.currentTarget && e.currentTarget.contains(hit);
  };
  return {
    onClick: e => { if (!skip(e) && !window.getSelection?.()?.toString()) onOpen(); },
    onKeyDown: e => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); onOpen(); } },
    tabIndex: 0,
    role: 'button',
    title: 'Open',
    className: extraClass ? `pulse-row-open ${extraClass}` : 'pulse-row-open',
    style: { cursor: 'pointer', ...extraStyle },
  };
}

export default function RecordDialog({ title, subtitle, badge, record, fields, children, actions, onClose, width = 620 }) {
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const list = (fields || autoFields(record))
    .filter(f => f && f[1] != null && f[1] !== '' && f[1] !== false)
    .map(([label, value]) => [label, typeof value === 'string' || typeof value === 'number' ? fmtValue(label, value) ?? value : value]);
  const isLong = v => typeof v === 'string' && v.length > 60;

  return (
    <div role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : 'Details'}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
      onClick={onClose}>
      <div onClick={e => e.stopPropagation()}
        style={{ width, maxWidth: '100%', maxHeight: 'calc(100vh - 32px)', display: 'flex', flexDirection: 'column', background: '#fff', borderRadius: 12, boxShadow: '0 20px 60px rgba(0,0,0,.18)' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '18px 22px 14px', borderBottom: '1px solid #f3f4f6' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: '#1f2937' }}>{title || 'Details'}</h3>
              {badge}
            </div>
            {subtitle && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 3 }}>{subtitle}</div>}
          </div>
          <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#6b7280', padding: 2 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '16px 22px', overflow: 'auto' }}>
          {list.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: '12px 18px' }}>
              {list.map(([label, value], i) => (
                <div key={`${label}-${i}`} style={isLong(value) ? { gridColumn: '1 / -1' } : undefined}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: '#9ca3af', textTransform: 'uppercase', letterSpacing: '.03em' }}>{label}</div>
                  <div style={{ fontSize: 13, color: '#111827', marginTop: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{value}</div>
                </div>
              ))}
            </div>
          )}
          {list.length === 0 && !children && <div style={{ fontSize: 13, color: '#9ca3af' }}>Nothing more to show for this row.</div>}
          {children && <div style={{ marginTop: list.length ? 18 : 0 }}>{children}</div>}
        </div>
        {actions && (
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap', padding: '12px 22px', borderTop: '1px solid #f3f4f6' }}>{actions}</div>
        )}
      </div>
    </div>
  );
}
