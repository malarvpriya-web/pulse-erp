// Shared pieces for Finance → Tax & Compliance (1 Dec 26).
import { useEffect } from 'react';
import { X } from 'lucide-react';
import { useFY } from '@/context/FYContext';
import { escapeHtml, csvCell, localDate } from '../../financeUtils';
import './tax.css';

export { escapeHtml, localDate };

export const inr = (n, dp = 2) => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
export const inr0 = (n) => inr(n, 0);

/** DD Mon YY (house date format) from 'YYYY-MM-DD' or a timestamp — no UTC shift for plain dates. */
export function fmtDate(v) {
  if (!v) return '—';
  const s = String(v);
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00`) : new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
}

export const errText = (e, fallback = 'Something went wrong') => e?.response?.data?.error || e?.response?.data?.message || e?.message || fallback;

/** The hub's financial year, from the shared FY selector. `long` = '2026-2027' (TDS/TCS); `start` = 2026. */
export function useTaxFY() {
  const fy = useFY();
  const months = fy.getMonthsInFY ? fy.getMonthsInFY() : [];
  const start = Number(String(fy.fyStart || months[0]?.startStr || '').slice(0, 4)) || (() => { const d = new Date(); return d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1; })();
  return { start, long: `${start}-${start + 1}`, label: fy.fyLabel || `FY ${start}-${String(start + 1).slice(2)}`, months };
}

export const QUARTERS = [
  { v: 'Q1', l: 'Q1 · Apr–Jun' }, { v: 'Q2', l: 'Q2 · Jul–Sep' }, { v: 'Q3', l: 'Q3 · Oct–Dec' }, { v: 'Q4', l: 'Q4 · Jan–Mar' },
];
/** Quarter containing today (or Q1 for a FY not yet started). */
export function currentQuarter() {
  const m = new Date().getMonth() + 1;
  return m >= 4 && m <= 6 ? 'Q1' : m <= 9 && m >= 7 ? 'Q2' : m >= 10 ? 'Q3' : 'Q4';
}

export function SubTabs({ tabs, active, onChange }) {
  return (
    <div className="tax-subtabs" role="tablist">
      {tabs.map(t => (
        <button key={t.id} type="button" role="tab" aria-selected={active === t.id}
          className={`tax-subtab${active === t.id ? ' is-on' : ''}`} onClick={() => onChange(t.id)}>
          {t.icon && <t.icon size={14} />}{t.label}
          {t.count ? <span className="tax-count">{t.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function Kpi({ label, value, sub, tone, onClick }) {
  return (
    <div className={`tax-kpi${tone ? ` is-${tone}` : ''}${onClick ? ' is-click' : ''}`} onClick={onClick}
      role={onClick ? 'button' : undefined} tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? (e => { if (e.key === 'Enter') onClick(); }) : undefined}>
      <div className="tax-kpi-label">{label}</div>
      <div className="tax-kpi-value">{value}</div>
      {sub && <div className="tax-kpi-sub">{sub}</div>}
    </div>
  );
}

export function Card({ title, sub, right, children, flush }) {
  return (
    <div className="tax-card">
      {(title || right) && (
        <div className="tax-card-head">
          <div style={{ flex: 1, minWidth: 0 }}>
            {title && <h3 className="tax-card-title">{title}</h3>}
            {sub && <div className="tax-card-sub">{sub}</div>}
          </div>
          {right}
        </div>
      )}
      <div className={flush ? 'tax-scroll' : 'tax-card-body'}>{children}</div>
    </div>
  );
}

export function Badge({ tone = 'muted', children }) {
  return <span className={`tax-badge b-${tone}`}>{children}</span>;
}

export function Note({ tone = 'info', children, icon: Icon }) {
  return <div className={`tax-note n-${tone}`}>{Icon && <Icon size={15} style={{ flexShrink: 0, marginTop: 1 }} />}<div>{children}</div></div>;
}

/** Centered form dialog (no side drawers). */
export function FormDialog({ title, subtitle, onClose, onSubmit, submitLabel = 'Save', busy, error, children, width = 640, extraActions }) {
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div role="dialog" aria-modal="true" aria-label={title} className="tax-dialog"
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
      onClick={onClose}>
      <form onClick={e => e.stopPropagation()} onSubmit={e => { e.preventDefault(); onSubmit?.(); }}
        style={{ width, maxWidth: '100%', maxHeight: 'calc(100vh - 32px)', display: 'flex', flexDirection: 'column', background: '#fff', borderRadius: 12, boxShadow: '0 20px 60px rgba(0,0,0,.18)' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '18px 22px 14px', borderBottom: '1px solid #f3f4f6' }}>
          <div style={{ flex: 1 }}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: '#1f2937' }}>{title}</h3>
            {subtitle && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 3 }}>{subtitle}</div>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#6b7280', padding: 2 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '16px 22px', overflow: 'auto' }}>
          {children}
          {error && <div className="tax-err" role="alert">{error}</div>}
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '12px 22px', borderTop: '1px solid #f3f4f6', flexWrap: 'wrap' }}>
          {extraActions}
          <button type="button" className="pulse-btn-secondary" onClick={onClose}>Cancel</button>
          {onSubmit && <button type="submit" className="pulse-btn-primary" disabled={busy}>{busy ? 'Saving…' : submitLabel}</button>}
        </div>
      </form>
    </div>
  );
}

export function Field({ label, hint, span, children }) {
  return (
    <div className={`tax-field${span ? ' span-2' : ''}`}>
      <label>{label}{children}</label>
      {hint && <div className="tax-hint">{hint}</div>}
    </div>
  );
}

/** Download rows as CSV. cols = [[header, row => value], …] */
export function downloadCsv(name, cols, rows) {
  const lines = [cols.map(c => csvCell(c[0])).join(','), ...rows.map(r => cols.map(c => csvCell(c[1](r))).join(','))];
  const url = URL.createObjectURL(new Blob([`${String.fromCharCode(0xFEFF)}${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url);
}

export function downloadBlob(name, data, type = 'text/csv') {
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  const a = document.createElement('a'); a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url);
}

/** Open a print window with escaped content. `bodyHtml` must already be escaped. */
export function printHtml(title, bodyHtml) {
  const w = window.open('', '_blank');
  if (!w) return false;
  w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:Arial,sans-serif;margin:28px;color:#111}h2{margin:0 0 4px}h3{margin:18px 0 6px;font-size:14px}
table{width:100%;border-collapse:collapse;font-size:12px;margin-top:8px}th,td{border:1px solid #ddd;padding:6px 8px;text-align:left}
th{background:#f3f4f6;font-size:11px}.num{text-align:right}.muted{color:#666;font-size:12px}.kv{display:grid;grid-template-columns:180px 1fr;gap:4px 12px;font-size:13px;margin-top:10px}
footer{margin-top:24px;font-size:11px;color:#888}</style></head><body>${bodyHtml}
<footer>Generated from Pulse ERP on ${escapeHtml(new Date().toLocaleString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' }))}. Verify against your books before filing.</footer></body></html>`);
  w.document.close();
  w.focus();
  w.print();
  return true;
}

export const sumBy = (rows, k) => rows.reduce((s, r) => s + (Number(typeof k === 'function' ? k(r) : r[k]) || 0), 0);
