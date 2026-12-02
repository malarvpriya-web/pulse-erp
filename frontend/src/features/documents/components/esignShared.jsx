/**
 * esignShared.jsx — pieces shared by Sign & Send, the Document Vault and the
 * "Send for e-sign" panels on other pages (rebuild 26–27 Nov 26).
 */
import { useEffect, useRef, useState } from 'react';
import { X, ChevronDown, Search } from 'lucide-react';
import api from '@/services/api/client';

export const PURPLE = '#6B3FDB';
export const LIGHT = '#f5f3ff';
export const BORDER = '#e5e7eb';

export const STATUS_META = {
  pending:  { bg: '#f3f4f6', color: '#4b5563', label: 'Draft' },
  sent:     { bg: '#ede9fe', color: '#5b21b6', label: 'Awaiting signature' },
  signed:   { bg: '#dcfce7', color: '#15803d', label: 'Signed' },
  declined: { bg: '#fee2e2', color: '#b91c1c', label: 'Declined' },
  revoked:  { bg: '#fef3c7', color: '#92400e', label: 'Revoked' },
  expired:  { bg: '#f3f4f6', color: '#6b7280', label: 'Expired' },
};
export const SIGNER_META = {
  pending:  { label: 'Not sent yet', color: '#6b7280' },
  otp_sent: { label: 'Invited', color: '#5b21b6' },
  signed:   { label: 'Signed', color: '#15803d' },
  declined: { label: 'Declined', color: '#b91c1c' },
};
export const statusMeta = (s) => STATUS_META[s] || STATUS_META.pending;

export function StatusBadge({ status }) {
  const m = statusMeta(status);
  return <span style={{ padding: '2px 10px', background: m.bg, color: m.color, borderRadius: 12, fontSize: 11, fontWeight: 700, whiteSpace: 'nowrap' }}>{m.label}</span>;
}

/** DD Mon YY. Date-only values are read as text (new Date('Y-M-D') is UTC midnight). */
export function fmtDate(v) {
  if (!v) return '—';
  const s = String(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.slice(0, 10));
  const d = m && s.length <= 10 ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(s);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
}
export function fmtDateTime(v) {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '—';
  return `${fmtDate(v)}, ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
}
export const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
export const errText = (e, fallback = 'Something went wrong') => e?.response?.data?.error || e?.response?.data?.message || e?.message || fallback;
export const publicUrl = (link) => `${window.location.origin}${link}`;

/** Download an authenticated file through the api client. */
export async function downloadAuthed(url, filename, onError) {
  try {
    const res = await api.get(url, { responseType: 'blob' });
    const blobUrl = URL.createObjectURL(res.data);
    const a = document.createElement('a');
    a.href = blobUrl; a.download = filename; document.body.appendChild(a); a.click();
    a.remove(); URL.revokeObjectURL(blobUrl);
  } catch (e) {
    let msg = 'Download not available yet';
    try { const t = await e?.response?.data?.text?.(); msg = JSON.parse(t).error || msg; } catch { /* keep default */ }
    onError?.(msg);
  }
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove(); return ok;
  }
}

/* ── Centered dialog (no side drawers — owner rule 17 Nov 26) ───────────── */
export function Dialog({ title, subtitle, onClose, children, footer, width = 620 }) {
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : 'Dialog'}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <div style={{ background: '#fff', borderRadius: 12, width, maxWidth: '100%', maxHeight: 'calc(100vh - 32px)', display: 'flex', flexDirection: 'column', boxShadow: '0 20px 60px rgba(0,0,0,.2)' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '16px 20px 12px', borderBottom: '1px solid #f3f4f6' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: '#111827' }}>{title}</h3>
            {subtitle && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 3 }}>{subtitle}</div>}
          </div>
          <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#6b7280', padding: 2 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '16px 20px', overflow: 'auto' }}>{children}</div>
        {footer && <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap', padding: '12px 20px', borderTop: '1px solid #f3f4f6' }}>{footer}</div>}
      </div>
    </div>
  );
}

export const inputStyle = { width: '100%', padding: '8px 10px', border: `1px solid ${BORDER}`, borderRadius: 8, fontSize: 13, boxSizing: 'border-box', background: '#fff' };
export const labelStyle = { fontSize: 12, fontWeight: 600, color: '#374151', display: 'block', marginBottom: 4 };
export function Field({ label, children, span }) {
  return <div style={span ? { gridColumn: '1 / -1' } : undefined}><label style={labelStyle}>{label}</label>{children}</div>;
}
export const btn = (kind = 'secondary') => ({
  padding: '8px 14px', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer',
  border: kind === 'primary' ? 'none' : kind === 'danger' ? '1px solid #fecaca' : `1px solid ${BORDER}`,
  background: kind === 'primary' ? PURPLE : '#fff',
  color: kind === 'primary' ? '#fff' : kind === 'danger' ? '#b91c1c' : '#374151',
});
export const smallBtn = (kind = 'secondary') => ({ ...btn(kind), padding: '4px 10px', fontSize: 12 });

/**
 * Picker for a linked record. Opens its list on click (owner rule: pickers
 * must be browsable dropdowns, not free text); typing narrows it.
 * value = { id, label } | null
 */
export function RecordPicker({ type, value, onChange, placeholder = 'Choose a record…', disabled }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const boxRef = useRef(null);

  useEffect(() => {
    if (!open || !type) return undefined;
    const ctl = new AbortController();
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const r = await api.get('/signatures/link-targets', { params: { type, q }, signal: ctl.signal });
        setRows(r.data?.data || []);
      } catch { if (!ctl.signal.aborted) setRows([]); }
      finally { if (!ctl.signal.aborted) setLoading(false); }
    }, 200);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [open, q, type]);

  useEffect(() => {
    const onDoc = e => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  return (
    <div ref={boxRef} style={{ position: 'relative' }}>
      <button type="button" disabled={disabled || !type} onClick={() => setOpen(o => !o)}
        style={{ ...inputStyle, display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: disabled || !type ? 'not-allowed' : 'pointer', color: value ? '#111827' : '#9ca3af', textAlign: 'left' }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{value?.label || (type ? placeholder : 'Choose the record type first')}</span>
        <ChevronDown size={14} color="#6b7280" />
      </button>
      {open && (
        <div style={{ position: 'absolute', zIndex: 20, top: 'calc(100% + 4px)', left: 0, right: 0, background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 8, boxShadow: '0 8px 24px rgba(0,0,0,.12)', maxHeight: 280, display: 'flex', flexDirection: 'column' }}>
          <div style={{ position: 'relative', padding: 6, borderBottom: '1px solid #f3f4f6' }}>
            <Search size={13} style={{ position: 'absolute', left: 14, top: 15, color: '#9ca3af' }} />
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Type to narrow…" style={{ ...inputStyle, paddingLeft: 28 }} />
          </div>
          <div style={{ overflow: 'auto' }}>
            {value && <button type="button" onClick={() => { onChange(null); setOpen(false); }} style={{ display: 'block', width: '100%', textAlign: 'left', padding: '8px 12px', border: 'none', background: '#fff', color: '#b91c1c', fontSize: 12, cursor: 'pointer' }}>Clear selection</button>}
            {loading && <div style={{ padding: 12, fontSize: 12, color: '#9ca3af' }}>Loading…</div>}
            {!loading && rows.length === 0 && <div style={{ padding: 12, fontSize: 12, color: '#9ca3af' }}>No records found.</div>}
            {!loading && rows.map(r => (
              <button type="button" key={r.id} onClick={() => { onChange(r); setOpen(false); }}
                style={{ display: 'block', width: '100%', textAlign: 'left', padding: '8px 12px', border: 'none', background: String(value?.id) === String(r.id) ? LIGHT : '#fff', fontSize: 13, cursor: 'pointer' }}>
                <div style={{ color: '#111827' }}>{r.label}</div>
                {(r.recipient_name || r.recipient_email) && <div style={{ fontSize: 11, color: '#6b7280' }}>{[r.recipient_name, r.recipient_email].filter(Boolean).join(' · ')}</div>}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** Cached /signatures/meta (link types, document types, admin flag). */
let metaCache = null;
export function useEsignMeta() {
  const [meta, setMeta] = useState(metaCache);
  useEffect(() => {
    if (metaCache) return undefined;
    let live = true;
    api.get('/signatures/meta').then(r => { metaCache = r.data?.data || null; if (live) setMeta(metaCache); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return meta || { link_types: [], doc_types: ['Other'], statuses: Object.keys(STATUS_META), is_admin: false };
}
