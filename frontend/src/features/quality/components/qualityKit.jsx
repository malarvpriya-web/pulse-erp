// Shared pieces for the Quality pages (12 Dec 26 FIX-ALL).
import { useCallback, useEffect, useState } from 'react';
import api from '@/services/api/client';
import PickList from '@/features/production/components/PickList';

export { PickList };

/* ── stages — one vocabulary with the backend (qualityCore.STAGES) ───────── */
export const STAGES = ['SUPPLIER', 'IQC', 'IPQC', 'FQC'];
export const STAGE_LABEL = { SUPPLIER: 'Supplier inspection', IQC: 'Incoming inspection', IPQC: 'In-process inspection', FQC: 'Final inspection' };
export const STAGE_SHORT = { SUPPLIER: 'Supplier', IQC: 'Incoming', IPQC: 'In-process', FQC: 'Final' };
export const STAGE_HELP = {
  SUPPLIER: 'At the supplier’s works before the lot ships (source / pre-dispatch inspection).',
  IQC: 'When material arrives — against a GRN, before it goes into stock.',
  IPQC: 'During production — against a production order or operation.',
  FQC: 'Finished product before FAT / dispatch.',
};

/* ── formatting ──────────────────────────────────────────────────────────── */
export const fmtD = d => (d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—');
export const fmtN = (v, dp = 0) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? '—'
  : Number(v).toLocaleString('en-IN', { maximumFractionDigits: dp }));
export const fmtPct = (v, dp = 1) => (v === null || v === undefined || v === '' ? '—' : `${Number(v).toFixed(dp)}%`);
export const fmtPpm = v => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-IN'));
export const today = () => new Date().toISOString().slice(0, 10);
export const dateOnly = d => (d ? String(d).slice(0, 10) : '');
export const errText = (e, fallback = 'Something went wrong') => e?.response?.data?.error || e?.message || fallback;

/* ── chips ───────────────────────────────────────────────────────────────── */
const TONES = {
  good: ['#dcfce7', '#15803d'], bad: ['#fee2e2', '#b91c1c'], warn: ['#fef3c7', '#92400e'],
  info: ['#dbeafe', '#1d4ed8'], brand: ['#ede9fe', '#5b21b6'], muted: ['#f3f4f6', '#4b5563'],
};
export const RESULT_TONE = { pass: 'good', passed: 'good', fail: 'bad', failed: 'bad', conditional: 'warn', in_progress: 'info', hold: 'warn' };
export const STATUS_TONE = {
  pending: 'muted', 'in-progress': 'info', in_progress: 'info', completed: 'good', cancelled: 'muted', open: 'bad', 'under-review': 'warn',
  resolved: 'info', closed: 'good', verified: 'good', planned: 'muted', calibrated: 'good', due: 'warn', overdue: 'bad', expired: 'bad', waived: 'muted',
  scheduled: 'muted', passed: 'good', failed: 'bad',
};
export const SEVERITY_TONE = { critical: 'bad', major: 'warn', minor: 'info' };
const pretty = s => String(s ?? '').replace(/[_-]+/g, ' ').replace(/^\w/, c => c.toUpperCase());

export function Chip({ value, tone, map, label }) {
  if (value === null || value === undefined || value === '') return <span style={{ color: '#9ca3af' }}>—</span>;
  const [bg, color] = TONES[tone || map?.[value] || 'muted'];
  return <span style={{ background: bg, color, padding: '2px 9px', borderRadius: 10, fontSize: 11.5, fontWeight: 700, whiteSpace: 'nowrap' }}>{label || pretty(value)}</span>;
}

/* ── layout bits ─────────────────────────────────────────────────────────── */
export const S = {
  th: { textAlign: 'left', padding: '10px 12px', fontSize: 12, color: '#6b7280', fontWeight: 600, borderBottom: '1px solid #f0f0f4', whiteSpace: 'nowrap', background: '#fafafc' },
  td: { padding: '10px 12px', fontSize: 13, borderBottom: '1px solid #f4f4f8', verticalAlign: 'top' },
  num: { textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
  card: { background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', overflowX: 'auto' },
  inp: { width: '100%', padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, boxSizing: 'border-box', background: '#fff' },
  lbl: { display: 'block', fontSize: 12, color: '#6b7280', marginTop: 10 },
  grid2: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 },
  grid3: { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12 },
  muted: { fontSize: 12, color: '#6b7280' },
  bar: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 },
};

export function Field({ label, children, span, hint }) {
  return (
    <label style={{ ...S.lbl, gridColumn: span ? `span ${span}` : undefined }}>
      {label}{children}
      {hint && <span style={{ display: 'block', fontSize: 11, color: '#9ca3af', marginTop: 2 }}>{hint}</span>}
    </label>
  );
}

export function Tabs({ tabs, value, onChange }) {
  return (
    <div role="tablist" style={{ display: 'flex', gap: 4, borderBottom: '1px solid #ececf3', marginBottom: 14, flexWrap: 'wrap' }}>
      {tabs.map(t => {
        const on = t.id === value;
        return (
          <button key={t.id} role="tab" aria-selected={on} type="button" onClick={() => onChange(t.id)}
            style={{ background: 'none', border: 'none', borderBottom: `2px solid ${on ? '#6B3FDB' : 'transparent'}`, color: on ? '#6B3FDB' : '#4b5563',
              fontWeight: on ? 700 : 500, padding: '9px 14px', cursor: 'pointer', fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 6 }}>
            {t.label}{t.count != null && <span style={{ fontSize: 11, background: on ? '#ede9fe' : '#f3f4f6', borderRadius: 10, padding: '0 7px' }}>{t.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function EmptyRow({ cols, loading, any, none = 'Nothing recorded yet.' }) {
  return (
    <tr><td colSpan={cols} style={{ ...S.td, color: '#9ca3af', textAlign: 'center', padding: 32 }}>
      {loading ? 'Loading…' : any ? 'No row matches the filters.' : none}
    </td></tr>
  );
}

/* ── data ────────────────────────────────────────────────────────────────── */
// GET /quality/lookups — every picker's list in one call, shared by the pages
// of one visit (cached for a minute).
let lookupCache = null; let lookupAt = 0; let lookupPending = null;
export function useQualityLookups() {
  const [data, setData] = useState(lookupCache || EMPTY_LOOKUPS);
  const reload = useCallback(async (force = false) => {
    if (!force && lookupCache && Date.now() - lookupAt < 60000) { setData(lookupCache); return lookupCache; }
    lookupPending = lookupPending || api.get('/quality/lookups').then(r => {
      const { success, ...rest } = r.data || {};
      lookupCache = { ...EMPTY_LOOKUPS, ...rest }; lookupAt = Date.now(); return lookupCache;
    }).finally(() => { lookupPending = null; });
    try { const d = await lookupPending; setData(d); return d; } catch { return data; }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { reload(); }, [reload]);
  return [data, reload];
}
const EMPTY_LOOKUPS = { vendors: [], items: [], grns: [], purchase_orders: [], production_orders: [], sales_orders: [], projects: [], employees: [], checklists: [], sampling_plans: [], instruments: [], ncrs: [] };
export const invalidateLookups = () => { lookupCache = null; };

// Downloads go through the API client so the Bearer token is sent — a plain
// <a href> to /api/... has no Authorization header and gets a 401.
export async function downloadCsv(path, filename, params = {}) {
  const r = await api.get(path, { params: { ...params, export: 'csv' }, responseType: 'blob' });
  saveBlob(r.data, filename);
}
export function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob instanceof Blob ? blob : new Blob([blob], { type: 'text/csv' }));
  const a = document.createElement('a'); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
// Client-side CSV for lists the server has no export for.
export function exportRows(filename, columns, rows) {
  const esc = v => { const s = v === null || v === undefined ? '' : String(v); const safe = /^[=+\-@]/.test(s) ? `'${s}` : s; return `"${safe.replace(/"/g, '""')}"`; };
  const csv = [columns.map(c => esc(c[0])).join(','), ...rows.map(r => columns.map(c => esc(typeof c[1] === 'function' ? c[1](r) : r[c[1]])).join(','))].join('\r\n');
  saveBlob(new Blob([csv], { type: 'text/csv' }), filename);
}

/* ── picker label helpers ────────────────────────────────────────────────── */
export const vendorLabel = v => v.vendor_name || `Vendor ${v.id}`;
export const vendorSub = v => [v.vendor_code, v.city].filter(Boolean).join(' · ');
export const itemLabel = i => i.item_name || i.item_code || `Item ${i.id}`;
export const itemSub = i => [i.item_code, i.unit_of_measure].filter(Boolean).join(' · ');
export const grnLabel = g => g.grn_number || `GRN ${g.id}`;
export const grnSub = g => [g.vendor_name, g.po_number, fmtD(g.received_date)].filter(x => x && x !== '—').join(' · ');
export const poLabel = p => p.po_number || `PO ${p.id}`;
export const poSub = p => [p.vendor_name, p.status].filter(Boolean).join(' · ');
export const woLabel = p => p.production_order_no || `Order ${p.id}`;
export const woSub = p => [p.product_name, p.quantity != null ? `qty ${fmtN(p.quantity)}` : '', p.status].filter(Boolean).join(' · ');
export const projectLabel = p => [p.project_code, p.project_name].filter(Boolean).join(' — ') || `Project ${p.id}`;
export const empLabel = e => e.name || `Employee ${e.id}`;
export const ncrLabel = n => `${n.ncr_number} — ${n.title}`;
