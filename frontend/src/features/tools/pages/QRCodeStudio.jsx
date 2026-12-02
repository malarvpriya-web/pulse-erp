/**
 * QRCodeStudio — create & share QR codes for files, links, text and visiting
 * cards. The QR encodes a public tracked URL (/api/v1/q/:token) so the file
 * itself is never sent — only the QR image is shared with customers/consultants.
 *
 * Tabs: Create · My QR Codes · All / Team QR Codes · Analytics.
 *   HR / admin see the whole company; a manager sees their team's codes
 *   (server decides — GET /qr-codes/access). Everyone else: Create + My.
 *
 * Audit 2026-11-26: no filters, rows didn't open, nothing could be edited
 * (a typo meant re-printing the QR), expired codes showed "Active", every
 * manager saw the whole company, no export, analytics had no trend, and the
 * subtitle pointed at the removed QR Attendance page.
 */
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import QRCode from 'qrcode';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { VizCard, HBarList, Donut, DonutLegend, TrendArea } from '@/components/charts/PulseViz';
import logoSrc from '@/assets/logo.png';
import { PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import ListFilters, { matchesSearch, optionsFrom } from '@/features/performance/components/ListFilters';
import {
  QrCode, FileUp, Link2, Type as TypeIcon, Contact, Download, Copy,
  Trash2, Power, RefreshCw, ScanLine, Users, BarChart3, Pencil, ExternalLink, FileSpreadsheet,
} from 'lucide-react';

const BORDER = '#e9e4ff';

const API_ROOT  = (api.defaults.baseURL || '').replace(/\/+$/, '');
const shareUrl  = token => `${API_ROOT}/q/${token}`;

const QR_TYPES = [
  { id: 'file',  label: 'File / Document', icon: FileUp,   hint: 'Manuals, certificates, brochures, JDs — customer scans and opens the file' },
  { id: 'url',   label: 'Web Link',        icon: Link2,    hint: 'Any website or portal link — scan redirects there' },
  { id: 'text',  label: 'Text Message',    icon: TypeIcon, hint: 'A note, instructions or announcement shown on scan' },
  { id: 'vcard', label: 'Visiting Card',   icon: Contact,  hint: 'Digital business card — scan offers "Add to contacts"' },
];

const RECIPIENT_TYPES = ['customer', 'consultant', 'vendor', 'partner', 'internal', 'other'];
const COLOR_PRESETS   = ['#000000', '#6B3FDB', '#1f2937', '#0f766e', '#b91c1c', '#1d4ed8'];
const FILE_ACCEPT     = '.pdf,.png,.jpg,.jpeg,.gif,.webp,.bmp,.txt,.csv,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.rtf,.zip,.rar,.7z,.mp4,.webm,.mp3,.wav,.dwg,.dxf,.step,.stp';

const TYPE_BADGE = {
  file:  { bg: '#f5f3ff', color: '#6B3FDB', label: 'File' },
  url:   { bg: '#dbeafe', color: '#1d4ed8', label: 'Link' },
  text:  { bg: '#f0fdf4', color: '#15803d', label: 'Text' },
  vcard: { bg: '#fff7ed', color: '#9a3412', label: 'Card' },
};
const cap = s => (s ? s[0].toUpperCase() + s.slice(1) : '');

const STATUS_BADGE = {
  active:   { bg: 'var(--color-success-bg, #dcfce7)', color: 'var(--color-success, #15803d)', label: 'Active' },
  inactive: { bg: '#fee2e2', color: 'var(--color-danger, #dc2626)', label: 'Inactive' },
  expired:  { bg: 'var(--color-warning-bg, #fef3c7)', color: 'var(--color-warning, #b45309)', label: 'Expired' },
};
const statusOf = r => (!r.is_active ? 'inactive' : (r.expires_at && new Date(r.expires_at) <= new Date() ? 'expired' : 'active'));

const PERIODS = [
  { value: '7', label: 'Last 7 days' }, { value: '30', label: 'Last 30 days' },
  { value: '90', label: 'Last 90 days' }, { value: '365', label: 'Last 12 months' },
];

/* ── QR canvas rendering (with optional centered logo) ─────────────────── */
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

async function renderQrToCanvas(canvas, text, { fg = '#000000', bg = '#FFFFFF', withLogo = false, size = 560 } = {}) {
  await QRCode.toCanvas(canvas, text, {
    errorCorrectionLevel: withLogo ? 'H' : 'M',
    margin: 2,
    width: size,
    color: { dark: fg, light: bg },
  });
  if (!withLogo) return;
  const img = new Image();
  await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = logoSrc; });
  const ctx   = canvas.getContext('2d');
  const plate = canvas.width * 0.26;
  const px    = (canvas.width - plate) / 2;
  ctx.fillStyle = '#fff';
  roundRect(ctx, px, px, plate, plate, plate * 0.18);
  ctx.fill();
  const inner = plate * 0.78;
  const ratio = Math.min(inner / img.width, inner / img.height);
  const w = img.width * ratio, h = img.height * ratio;
  ctx.drawImage(img, (canvas.width - w) / 2, (canvas.width - h) / 2, w, h);
}

async function downloadQrPng(record, filenameBase) {
  const canvas = document.createElement('canvas');
  await renderQrToCanvas(canvas, shareUrl(record.share_token), {
    fg: record.fg_color || '#000000',
    bg: record.bg_color || '#FFFFFF',
    withLogo: !!record.with_logo,
    size: 900,
  });
  await new Promise(resolve => canvas.toBlob(blob => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(filenameBase || 'qr-code').replace(/[^\w -]/g, '_')}.png`;
    a.click();
    URL.revokeObjectURL(a.href);
    resolve();
  }, 'image/png'));
}

function downloadCsv(filename, header, rows) {
  const cell = v => {
    const s = v == null ? '' : String(v);
    // Leading = + - @ would run as a formula in Excel.
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const csv = [header, ...rows].map(r => r.map(cell).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([String.fromCharCode(0xFEFF) + csv], { type: 'text/csv;charset=utf-8' }));
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** DD Mon YY, HH:MM (house standard). */
const fmtDate = ts => {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })}, ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
};
const fmtSize = b => b == null ? '' : b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;
/** ISO → value for <input type="datetime-local"> in local time. */
const toLocalInput = ts => {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const nowLocal = () => toLocalInput(new Date(Date.now() + 60 * 1000));
const apiErr = (e, fb) => e?.response?.data?.error || e?.response?.data?.message || fb;

const inputStyle = {
  width: '100%', padding: '9px 12px', borderRadius: 8,
  border: `1px solid ${BORDER}`, fontSize: 14, boxSizing: 'border-box', outline: 'none', background: '#fff',
};
const labelStyle = { fontSize: 13, fontWeight: 600, color: '#374151', display: 'block', marginBottom: 5 };

const EMPTY_VCARD = { name: '', designation: '', organization: '', phone: '', email: '', website: '', address: '' };
const VCARD_FIELDS = [
  ['name', 'Full Name *'], ['designation', 'Designation'], ['organization', 'Company'],
  ['phone', 'Phone'], ['email', 'Email'], ['website', 'Website'],
];

const Badge = ({ b }) => (
  <span style={{ padding: '2px 10px', borderRadius: 10, fontSize: 11, fontWeight: 700, background: b.bg, color: b.color, whiteSpace: 'nowrap' }}>{b.label}</span>
);

/* ── Colour + logo picker (shared by Create and Edit) ─────────────────── */
function StylePicker({ fg, setFg, withLogo, setWithLogo }) {
  return (
    <>
      <label style={labelStyle}>QR Colour</label>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {COLOR_PRESETS.map(c => (
          <button key={c} type="button" onClick={() => setFg(c)} title={c} aria-label={`Colour ${c}`}
            style={{ width: 26, height: 26, borderRadius: 8, background: c, cursor: 'pointer',
              border: fg.toLowerCase() === c.toLowerCase() ? '3px solid #a78bfa' : '2px solid #e5e7eb' }} />
        ))}
        <input type="color" value={fg} onChange={e => setFg(e.target.value)} aria-label="Custom colour"
          title="Custom colour" style={{ width: 34, height: 30, border: `1px solid ${BORDER}`, borderRadius: 8, background: '#fff', cursor: 'pointer', padding: 2 }} />
      </div>
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, fontSize: 13.5, color: '#374151', fontWeight: 600, cursor: 'pointer' }}>
        <input type="checkbox" checked={withLogo} onChange={e => setWithLogo(e.target.checked)} />
        Place our company logo in the centre
      </label>
    </>
  );
}

function VcardFields({ vcard, setVcard }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
      {VCARD_FIELDS.map(([k, lbl]) => (
        <div key={k}>
          <label style={labelStyle}>{lbl}</label>
          <input style={inputStyle} value={vcard[k] || ''} onChange={e => setVcard(v => ({ ...v, [k]: e.target.value }))}
            type={k === 'email' ? 'email' : k === 'phone' ? 'tel' : k === 'website' ? 'url' : 'text'} />
        </div>
      ))}
      <div style={{ gridColumn: '1 / -1' }}>
        <label style={labelStyle}>Address</label>
        <input style={inputStyle} value={vcard.address || ''} onChange={e => setVcard(v => ({ ...v, address: e.target.value }))} />
      </div>
    </div>
  );
}

/* ── "Created For": type first, then a list for parties we hold ───────── */
// Customer → CRM accounts, Vendor → vendors, Internal → employees: picked from
// a list that opens on click (owner rule — pickers are browsable). Consultant,
// Partner and Other are rarely in the system, so they stay a typed name.
const LISTED = { customer: 'customer', vendor: 'vendor', internal: 'employee' };

function RecipientPicker({ type, setType, name, setName }) {
  const listed = LISTED[type];
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [opts, setOpts] = useState([]);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef(null);

  useEffect(() => {
    if (!open || !listed) return undefined;
    let live = true;
    setBusy(true);
    const t = setTimeout(() => {
      api.get('/qr-codes/recipients', { params: { type, q } })
        .then(r => { if (live) setOpts(r.data.data || []); })
        .catch(() => { if (live) setOpts([]); })
        .finally(() => { if (live) setBusy(false); });
    }, 200);
    return () => { live = false; clearTimeout(t); };
  }, [open, q, type, listed]);

  useEffect(() => {
    if (!open) return undefined;
    const off = e => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', off);
    return () => document.removeEventListener('mousedown', off);
  }, [open]);

  const changeType = (t) => { setType(t); setName(''); setQ(''); setOpen(false); };

  return (
    <div style={{ display: 'flex', gap: 8 }}>
      <select style={{ ...inputStyle, width: 130, flexShrink: 0 }} value={type} onChange={e => changeType(e.target.value)} aria-label="Created for — type">
        {RECIPIENT_TYPES.map(t => <option key={t} value={t}>{cap(t)}</option>)}
      </select>
      {!listed ? (
        <input style={{ ...inputStyle, flex: 1, minWidth: 0 }} value={name} onChange={e => setName(e.target.value)}
          placeholder={`${cap(type)} name`} aria-label="Created for — name" />
      ) : (
        <div ref={boxRef} style={{ position: 'relative', flex: 1, minWidth: 0 }}>
          <input style={{ ...inputStyle, cursor: 'pointer' }} readOnly={!open}
            value={open ? q : name} placeholder={`Choose ${listed}…`} aria-label="Created for — name"
            aria-expanded={open} role="combobox"
            onClick={() => { if (!open) { setQ(''); setOpen(true); } }}
            onFocus={() => { if (!open) { setQ(''); setOpen(true); } }}
            onChange={e => setQ(e.target.value)}
            onKeyDown={e => { if (e.key === 'Escape') setOpen(false); }} />
          {name && !open && (
            <button type="button" onClick={() => setName('')} aria-label="Clear"
              style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: '#9ca3af', fontSize: 16 }}>×</button>
          )}
          {open && (
            <div role="listbox" style={{ position: 'absolute', zIndex: 10000, top: 'calc(100% + 4px)', left: 0, right: 0, maxHeight: 240, overflowY: 'auto', background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 8, boxShadow: '0 8px 24px rgba(0,0,0,.08)' }}>
              {busy && !opts.length ? (
                <div style={{ padding: 10, fontSize: 13, color: '#9ca3af' }}>Loading…</div>
              ) : opts.length === 0 ? (
                <div style={{ padding: 10, fontSize: 12.5, color: '#6b7280' }}>
                  No {listed} found{q ? ` for “${q}”` : ''}. Not in the system? Choose <b>Other</b> and type the name.
                </div>
              ) : opts.map(o => (
                <div key={o.id} role="option" aria-selected={o.name === name} tabIndex={0}
                  onMouseDown={e => { e.preventDefault(); setName(o.name); setOpen(false); }}
                  onKeyDown={e => { if (e.key === 'Enter') { setName(o.name); setOpen(false); } }}
                  style={{ padding: '8px 12px', cursor: 'pointer', fontSize: 13, borderBottom: '1px solid #f3f4f6', background: o.name === name ? '#f5f3ff' : '#fff' }}>
                  <div style={{ fontWeight: 600, color: '#1f2937' }}>{o.name}</div>
                  {o.sub && <div style={{ fontSize: 11, color: '#9ca3af' }}>{o.sub}</div>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* ── Live QR thumbnail for a saved record ─────────────────────────────── */
function QrThumb({ record, size = 180 }) {
  const ref = useRef(null);
  useEffect(() => {
    if (ref.current && record?.share_token) {
      renderQrToCanvas(ref.current, shareUrl(record.share_token), {
        fg: record.fg_color || '#000000', bg: record.bg_color || '#FFFFFF', withLogo: !!record.with_logo, size: 300,
      }).catch(() => {});
    }
  }, [record]);
  return <canvas ref={ref} style={{ width: size, height: size, border: `1px solid ${BORDER}`, borderRadius: 12 }} />;
}

/* ── Edit dialog ──────────────────────────────────────────────────────── */
function EditDialog({ record, onClose, onSaved }) {
  const toast = useToast();
  const vc = typeof record.vcard === 'string' ? (() => { try { return JSON.parse(record.vcard); } catch { return {}; } })() : (record.vcard || {});
  const [title, setTitle]       = useState(record.title || '');
  const [recipient, setRecipient] = useState(record.recipient_name || '');
  const [recType, setRecType]   = useState(record.recipient_type || 'customer');
  const [fg, setFg]             = useState(record.fg_color || '#000000');
  const [withLogo, setWithLogo] = useState(!!record.with_logo);
  const [expiresAt, setExpiresAt] = useState(toLocalInput(record.expires_at));
  const [targetUrl, setTargetUrl] = useState(record.target_url || '');
  const [contentText, setContentText] = useState(record.content_text || '');
  const [vcard, setVcard]       = useState({ ...EMPTY_VCARD, ...vc });
  const [file, setFile]         = useState(null);
  const [saving, setSaving]     = useState(false);

  const save = async () => {
    if (!title.trim()) return toast.error('Title is required');
    if (record.qr_type === 'url' && !/^https?:\/\/\S+$/i.test(targetUrl.trim())) return toast.error('Enter a valid link starting with http:// or https://');
    if (record.qr_type === 'text' && !contentText.trim()) return toast.error('Enter the text to share');
    if (record.qr_type === 'vcard' && !vcard.name.trim()) return toast.error('Visiting card needs at least a name');
    if (expiresAt && new Date(expiresAt) <= new Date()) return toast.error('Expiry must be in the future');
    setSaving(true);
    try {
      const fd = new FormData();
      fd.append('title', title.trim());
      fd.append('recipient_name', recipient.trim());
      fd.append('recipient_type', recType);
      fd.append('fg_color', fg);
      fd.append('with_logo', String(withLogo));
      fd.append('expires_at', expiresAt ? new Date(expiresAt).toISOString() : '');
      if (record.qr_type === 'url')   fd.append('target_url', targetUrl.trim());
      if (record.qr_type === 'text')  fd.append('content_text', contentText.trim());
      if (record.qr_type === 'vcard') fd.append('vcard', JSON.stringify(vcard));
      if (record.qr_type === 'file' && file) fd.append('file', file);
      const r = await api.patch(`/qr-codes/${record.id}`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      toast.success('QR code updated — the printed QR keeps working');
      onSaved(r.data.data);
    } catch (e) {
      toast.error(apiErr(e, 'Failed to update QR code'));
    } finally { setSaving(false); }
  };

  return (
    <RecordDialog title={`Edit — ${record.title}`} subtitle="The QR image stays the same, so codes already printed or sent open the new content."
      width={680} onClose={onClose} fields={[]}
      actions={<>
        <button className="pulse-btn-secondary" onClick={onClose} disabled={saving}>Cancel</button>
        <button className="pulse-btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save Changes'}</button>
      </>}>
      <div style={{ display: 'grid', gap: 14 }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
          <div>
            <label style={labelStyle}>Title *</label>
            <input style={inputStyle} value={title} maxLength={255} onChange={e => setTitle(e.target.value)} />
          </div>
          <div>
            <label style={labelStyle}>Created For</label>
            <RecipientPicker type={recType} setType={setRecType} name={recipient} setName={setRecipient} />
          </div>
        </div>

        {record.qr_type === 'file' && (
          <div>
            <label style={labelStyle}>Replace file <span style={{ fontWeight: 400, color: '#9ca3af' }}>(optional — now: {record.file_name || '—'})</span></label>
            <input type="file" accept={FILE_ACCEPT} onChange={e => setFile(e.target.files?.[0] || null)} style={{ ...inputStyle, padding: 8 }} />
            {file && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 6 }}>{file.name} · {fmtSize(file.size)}</div>}
          </div>
        )}
        {record.qr_type === 'url' && (
          <div>
            <label style={labelStyle}>Link *</label>
            <input style={inputStyle} type="url" value={targetUrl} onChange={e => setTargetUrl(e.target.value)} placeholder="https://…" />
          </div>
        )}
        {record.qr_type === 'text' && (
          <div>
            <label style={labelStyle}>Text *</label>
            <textarea style={{ ...inputStyle, minHeight: 90, resize: 'vertical' }} value={contentText} onChange={e => setContentText(e.target.value)} />
          </div>
        )}
        {record.qr_type === 'vcard' && <VcardFields vcard={vcard} setVcard={setVcard} />}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14, borderTop: `1px solid ${BORDER}`, paddingTop: 14 }}>
          <div><StylePicker fg={fg} setFg={setFg} withLogo={withLogo} setWithLogo={setWithLogo} /></div>
          <div>
            <label style={labelStyle}>Expiry</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input type="datetime-local" style={{ ...inputStyle, flex: 1, minWidth: 0 }} value={expiresAt} min={nowLocal()} onChange={e => setExpiresAt(e.target.value)} />
              {expiresAt && <button type="button" className="pulse-btn-secondary" onClick={() => setExpiresAt('')}>No expiry</button>}
            </div>
          </div>
        </div>
      </div>
    </RecordDialog>
  );
}

export default function QRCodeStudio() {
  const toast = useToast();

  // Which wider views the caller has — decided by the server (company-wide for
  // HR/admin, team for anyone who manages people), not guessed from a role.
  const [access, setAccess] = useState({ full: false, team: false });
  useEffect(() => {
    api.get('/qr-codes/access').then(r => setAccess(r.data.data || { full: false, team: false })).catch(() => {});
  }, []);
  const wide = access.full || access.team;
  const wideLabel = access.full ? 'All QR Codes' : 'Team QR Codes';

  const [tab, setTab] = useState('create');

  /* ── Create form state ── */
  const [qrType, setQrType]       = useState('file');
  const [title, setTitle]         = useState('');
  const [recipient, setRecipient] = useState('');
  const [recType, setRecType]     = useState('customer');
  const [file, setFile]           = useState(null);
  const [targetUrl, setTargetUrl] = useState('');
  const [contentText, setContentText] = useState('');
  const [vcard, setVcard]         = useState(EMPTY_VCARD);
  const [fgColor, setFgColor]     = useState('#000000');
  const [withLogo, setWithLogo]   = useState(true);
  const [expiresAt, setExpiresAt] = useState('');
  const [creating, setCreating]   = useState(false);
  const [created, setCreated]     = useState(null);   // record returned by POST
  const fileInputRef = useRef(null);

  /* ── List / analytics state ── */
  const [mine, setMine]       = useState([]);
  const [all, setAll]         = useState([]);
  const [stats, setStats]     = useState(null);
  const [days, setDays]       = useState('30');
  const [loading, setLoading] = useState(false);
  const [confirmDel, setConfirmDel] = useState(null); // record pending delete
  const [openRec, setOpenRec] = useState(null);       // { record, scans }
  const [editRec, setEditRec] = useState(null);

  /* ── Filters (one set per list tab) ── */
  const EMPTY_F = { q: '', type: '', status: '', rtype: '', creator: '' };
  const [fMine, setFMine] = useState(EMPTY_F);
  const [fAll, setFAll]   = useState(EMPTY_F);

  const previewRef = useRef(null);
  const resultRef  = useRef(null);

  /* ── Live style preview (placeholder payload until created) ── */
  useEffect(() => {
    if (tab !== 'create' || created) return;
    const canvas = previewRef.current;
    if (!canvas) return;
    renderQrToCanvas(canvas, 'https://pulse-erp/qr-style-preview', {
      fg: fgColor, bg: '#FFFFFF', withLogo, size: 300,
    }).catch(() => {});
  }, [tab, fgColor, withLogo, created]);

  /* ── Render the real QR once created ── */
  useEffect(() => {
    if (!created) return;
    const canvas = resultRef.current;
    if (!canvas) return;
    renderQrToCanvas(canvas, shareUrl(created.share_token), {
      fg: created.fg_color, bg: created.bg_color, withLogo: !!created.with_logo, size: 300,
    }).catch(() => {});
  }, [created]);

  const loadMine = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/qr-codes/mine'); setMine(r.data.data || []); }
    catch (e) { toast.error(apiErr(e, 'Failed to load your QR codes')); }
    finally { setLoading(false); }
  }, [toast]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/qr-codes/all'); setAll(r.data.data || []); }
    catch (e) { toast.error(apiErr(e, 'Failed to load QR codes')); }
    finally { setLoading(false); }
  }, [toast]);

  const loadStats = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/qr-codes/stats', { params: { days } }); setStats(r.data.data || null); }
    catch (e) { toast.error(apiErr(e, 'Failed to load analytics')); }
    finally { setLoading(false); }
  }, [toast, days]);

  useEffect(() => {
    if (tab === 'mine') loadMine();
    if (tab === 'all' && wide) loadAll();
    if (tab === 'stats' && wide) loadStats();
  }, [tab, wide, loadMine, loadAll, loadStats]);

  const refreshCurrent = () => {
    if (tab === 'all') loadAll();
    else if (tab === 'stats') loadStats();
    else loadMine();
  };

  /* ── Create ── */
  const resetForm = () => {
    setTitle(''); setRecipient(''); setRecType('customer'); setFile(null);
    setTargetUrl(''); setContentText(''); setVcard(EMPTY_VCARD); setExpiresAt('');
    setCreated(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleCreate = async () => {
    if (!title.trim()) return toast.error('Give this QR code a title');
    if (qrType === 'file' && !file) return toast.error('Choose a file to share');
    if (qrType === 'file' && file.size > 25 * 1024 * 1024) return toast.error('File is larger than 25 MB');
    if (qrType === 'url' && !/^https?:\/\/\S+$/i.test(targetUrl.trim())) return toast.error('Enter a valid link starting with http:// or https://');
    if (qrType === 'text' && !contentText.trim()) return toast.error('Enter the text to share');
    if (qrType === 'vcard' && !vcard.name.trim()) return toast.error('Visiting card needs at least a name');
    if (expiresAt && new Date(expiresAt) <= new Date()) return toast.error('Expiry must be in the future');

    setCreating(true);
    try {
      const fd = new FormData();
      fd.append('title', title.trim());
      fd.append('qr_type', qrType);
      fd.append('recipient_name', recipient.trim());
      fd.append('recipient_type', recType);
      fd.append('fg_color', fgColor);
      fd.append('bg_color', '#FFFFFF');
      fd.append('with_logo', String(withLogo));
      if (expiresAt) fd.append('expires_at', new Date(expiresAt).toISOString());
      if (qrType === 'file')  fd.append('file', file);
      if (qrType === 'url')   fd.append('target_url', targetUrl.trim());
      if (qrType === 'text')  fd.append('content_text', contentText.trim());
      if (qrType === 'vcard') fd.append('vcard', JSON.stringify(vcard));

      const r = await api.post('/qr-codes', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      setCreated(r.data.data);
      toast.success('QR code created — download and share it');
    } catch (e) {
      toast.error(apiErr(e, 'Failed to create QR code'));
    } finally {
      setCreating(false);
    }
  };

  const copyLink = async (token) => {
    try { await navigator.clipboard.writeText(shareUrl(token)); toast.success('Link copied'); }
    catch { toast.error('Could not copy — copy it manually'); }
  };

  const replaceRow = (rec) => {
    const patch = list => list.map(x => (x.id === rec.id ? { ...x, ...rec } : x));
    setMine(patch); setAll(patch);
    setOpenRec(o => (o && o.record.id === rec.id ? { ...o, record: { ...o.record, ...rec } } : o));
  };

  const toggleActive = async (rec) => {
    try {
      const r = await api.patch(`/qr-codes/${rec.id}/toggle`);
      toast.success(rec.is_active ? 'QR code deactivated' : 'QR code reactivated');
      replaceRow(r.data.data);
    } catch (e) { toast.error(apiErr(e, 'Failed to update')); }
  };

  const doDelete = async () => {
    const rec = confirmDel;
    setConfirmDel(null);
    try {
      await api.delete(`/qr-codes/${rec.id}`);
      toast.success('QR code deleted');
      setMine(l => l.filter(x => x.id !== rec.id));
      setAll(l => l.filter(x => x.id !== rec.id));
      setOpenRec(o => (o && o.record.id === rec.id ? null : o));
    } catch (e) { toast.error(apiErr(e, 'Failed to delete')); }
  };

  const openRecord = async (rec) => {
    setOpenRec({ record: rec, scans: null });
    try {
      const r = await api.get(`/qr-codes/${rec.id}/scans`);
      setOpenRec(o => (o && o.record.id === rec.id ? { ...o, scans: r.data.data || [] } : o));
    } catch (e) {
      setOpenRec(o => (o && o.record.id === rec.id ? { ...o, scans: [] } : o));
      toast.error(apiErr(e, 'Failed to load scan log'));
    }
  };

  const tabs = [
    { id: 'create', label: 'Create QR', icon: QrCode },
    { id: 'mine',   label: 'My QR Codes', icon: ScanLine },
    ...(wide ? [
      { id: 'all',   label: wideLabel, icon: Users },
      { id: 'stats', label: 'Analytics', icon: BarChart3 },
    ] : []),
  ];

  /* ── Filtering ── */
  const applyFilters = (rows, f) => rows.filter(r =>
    (!f.type || r.qr_type === f.type)
    && (!f.status || statusOf(r) === f.status)
    && (!f.rtype || (r.recipient_type || 'other') === f.rtype)
    && (!f.creator || String(r.created_by) === f.creator)
    && matchesSearch(f.q, r.title, r.recipient_name, r.file_name, r.target_url, r.content_text, r.creator_name, r.creator_office_id),
  );
  const mineShown = useMemo(() => applyFilters(mine, fMine), [mine, fMine]);
  const allShown  = useMemo(() => applyFilters(all, fAll), [all, fAll]);    
  const creatorOptions = useMemo(() => {
    const seen = new Map();
    all.forEach(r => { if (!seen.has(r.created_by)) seen.set(r.created_by, `${r.creator_name || 'Unknown'}${r.creator_office_id ? ` (${r.creator_office_id})` : ''}`); });
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([v, l]) => ({ value: String(v), label: l }));
  }, [all]);

  const exportCsv = (rows, showCreator) => {
    if (!rows.length) return toast.error('Nothing to export');
    const header = ['Title', 'Type', ...(showCreator ? ['Created By', 'Employee ID'] : []), 'Created For', 'Recipient Type', 'Content', 'Scans', 'Last Scanned', 'Created', 'Expires', 'Status', 'Share Link'];
    downloadCsv(`qr-codes-${new Date().toISOString().slice(0, 10)}.csv`, header, rows.map(r => [
      r.title, TYPE_BADGE[r.qr_type]?.label || r.qr_type,
      ...(showCreator ? [r.creator_name || '', r.creator_office_id || ''] : []),
      r.recipient_name || '', cap(r.recipient_type || ''),
      r.qr_type === 'file' ? r.file_name : r.qr_type === 'url' ? r.target_url : r.qr_type === 'text' ? r.content_text : (r.vcard?.name || ''),
      r.scan_count ?? 0, fmtDate(r.last_scanned_at), fmtDate(r.created_at), r.expires_at ? fmtDate(r.expires_at) : 'Never',
      STATUS_BADGE[statusOf(r)].label, shareUrl(r.share_token),
    ]));
  };

  /* ── Filter bar ── */
  const renderFilters = (f, setF, rows, shown, showCreator) => (
    <ListFilters search={f.q} onSearch={q => setF(x => ({ ...x, q }))}
      placeholder={showCreator ? 'Search title, recipient, file, employee…' : 'Search title, recipient, file…'}
      noun="QR code" shown={shown.length} total={rows.length} onClear={() => setF(EMPTY_F)}
      selects={[
        { key: 'type', label: 'Types', value: f.type, onChange: v => setF(x => ({ ...x, type: v })),
          options: QR_TYPES.map(t => ({ value: t.id, label: TYPE_BADGE[t.id].label })) },
        { key: 'status', label: 'Statuses', value: f.status, onChange: v => setF(x => ({ ...x, status: v })),
          options: Object.entries(STATUS_BADGE).map(([v, b]) => ({ value: v, label: b.label })) },
        { key: 'rtype', label: 'Recipients', value: f.rtype, onChange: v => setF(x => ({ ...x, rtype: v })),
          options: optionsFrom(rows, r => r.recipient_type || 'other', cap) },
        ...(showCreator ? [{ key: 'creator', label: 'Employees', value: f.creator, width: 180,
          onChange: v => setF(x => ({ ...x, creator: v })), options: creatorOptions }] : []),
      ]}>
      <button type="button" className="pulse-btn-secondary" onClick={() => exportCsv(shown, showCreator)}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <FileSpreadsheet size={14} /> Export CSV
      </button>
    </ListFilters>
  );

  /* ── Shared table for mine/all ── */
  const renderTable = (rows, totalRows, showCreator) => (
    <div style={{ background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 12, overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
        <thead>
          <tr style={{ background: '#f5f3ff' }}>
            {['Title', 'Type', ...(showCreator ? ['Created By'] : []), 'Created For', 'Scans', 'Last Scanned', 'Created', 'Expires', 'Status', 'Actions'].map(h => (
              <th key={h} style={{ padding: '10px 14px', textAlign: 'left', fontWeight: 700, color: '#374151', borderBottom: `1px solid ${BORDER}`, whiteSpace: 'nowrap' }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr><td colSpan={showCreator ? 10 : 9} style={{ padding: 36, textAlign: 'center', color: '#9ca3af' }}>
              {loading ? 'Loading…' : totalRows ? 'No QR codes match these filters.' : 'No QR codes yet. Create one from the Create QR tab.'}
            </td></tr>
          ) : rows.map(r => {
            const badge = TYPE_BADGE[r.qr_type] || TYPE_BADGE.file;
            return (
              <tr key={r.id} {...rowOpen(() => openRecord(r))} style={{ borderBottom: `1px solid ${BORDER}`, cursor: 'pointer' }}>
                <td style={{ padding: '10px 14px', fontWeight: 600, color: '#1f2937' }}>
                  {r.title}
                  {r.qr_type === 'file' && r.file_name && (
                    <div style={{ fontSize: 11, color: '#9ca3af', fontWeight: 400 }}>{r.file_name}{fmtSize(r.file_size_bytes) && ` · ${fmtSize(r.file_size_bytes)}`}</div>
                  )}
                </td>
                <td style={{ padding: '10px 14px' }}><Badge b={badge} /></td>
                {showCreator && (
                  <td style={{ padding: '10px 14px', color: '#374151', whiteSpace: 'nowrap' }}>
                    {r.creator_name || '—'}
                    {r.creator_office_id && <span style={{ color: '#9ca3af', fontSize: 11 }}> · {r.creator_office_id}</span>}
                  </td>
                )}
                <td style={{ padding: '10px 14px', color: '#6b7280', whiteSpace: 'nowrap' }}>
                  {r.recipient_name || '—'}
                  {r.recipient_type && <span style={{ color: '#9ca3af', fontSize: 11 }}> ({r.recipient_type})</span>}
                </td>
                <td style={{ padding: '10px 14px', fontWeight: 700, color: r.scan_count > 0 ? '#15803d' : '#9ca3af' }}>{r.scan_count ?? 0}</td>
                <td style={{ padding: '10px 14px', color: '#6b7280', whiteSpace: 'nowrap' }}>{fmtDate(r.last_scanned_at)}</td>
                <td style={{ padding: '10px 14px', color: '#6b7280', whiteSpace: 'nowrap' }}>{fmtDate(r.created_at)}</td>
                <td style={{ padding: '10px 14px', color: '#6b7280', whiteSpace: 'nowrap' }}>{r.expires_at ? fmtDate(r.expires_at) : 'Never'}</td>
                <td style={{ padding: '10px 14px' }}><Badge b={STATUS_BADGE[statusOf(r)]} /></td>
                <td style={{ padding: '10px 8px', whiteSpace: 'nowrap' }}>
                  <button title="Download QR PNG" aria-label="Download QR PNG" onClick={() => downloadQrPng(r, r.title)} style={iconBtn}><Download size={15} /></button>
                  <button title="Copy share link" aria-label="Copy share link" onClick={() => copyLink(r.share_token)} style={iconBtn}><Copy size={15} /></button>
                  {r.can_edit && <button title="Edit" aria-label="Edit" onClick={() => setEditRec(r)} style={iconBtn}><Pencil size={15} /></button>}
                  <button title={r.is_active ? 'Deactivate' : 'Reactivate'} aria-label={r.is_active ? 'Deactivate' : 'Reactivate'} onClick={() => toggleActive(r)} style={{ ...iconBtn, color: r.is_active ? '#6d28d9' : '#15803d' }}><Power size={15} /></button>
                  {r.can_edit && <button title="Delete" aria-label="Delete" onClick={() => setConfirmDel(r)} style={{ ...iconBtn, color: '#dc2626' }}><Trash2 size={15} /></button>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  /* ── Record dialog contents ── */
  const recordFields = (r) => {
    const v = r.vcard && typeof r.vcard === 'object' ? r.vcard : {};
    return [
      ['Type', TYPE_BADGE[r.qr_type]?.label],
      ['Status', STATUS_BADGE[statusOf(r)].label],
      r.creator_name && ['Created By', `${r.creator_name}${r.creator_office_id ? ` · ${r.creator_office_id}` : ''}`],
      ['Created For', r.recipient_name ? `${r.recipient_name} (${r.recipient_type})` : cap(r.recipient_type || '—')],
      r.qr_type === 'file' && ['File', `${r.file_name || '—'}${r.file_size_bytes ? ` · ${fmtSize(r.file_size_bytes)}` : ''}`],
      r.qr_type === 'url' && ['Link', r.target_url],
      r.qr_type === 'text' && ['Text', r.content_text],
      r.qr_type === 'vcard' && ['Card', [v.name, v.designation, v.organization, v.phone, v.email, v.website, v.address].filter(Boolean).join(' · ')],
      ['Scans', String(r.scan_count ?? 0)],
      ['Last Scanned', fmtDate(r.last_scanned_at)],
      ['Created', fmtDate(r.created_at)],
      ['Expires', r.expires_at ? fmtDate(r.expires_at) : 'Never'],
      ['Share Link', shareUrl(r.share_token)],
    ].filter(Boolean);
  };

  const dailyData = (stats?.daily || []).map(d => {
    const [y, m, dd] = d.day.split('-').map(Number);
    return { label: new Date(Date.UTC(y, m - 1, dd)).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' }), value: d.scans };
  });

  return (
    <PageShell dock={
      <PageHero
        icon={QrCode}
        eyebrow="tools"
        title="QR Code Studio"
        subtitle="Turn files, links, text and visiting cards into shareable QR codes. Send only the QR — every scan is tracked, and you can edit what it opens without re-printing it."
        actions={tab !== 'create' && (
          <button className="plh-cta" onClick={refreshCurrent}>
            <RefreshCw size={14} /> Refresh
          </button>
        )}
      />
    }>
      {/* Tabs */}
      <div role="tablist" style={{ display: 'flex', gap: 6, marginBottom: 22, borderBottom: `2px solid ${BORDER}`, flexWrap: 'wrap' }}>
        {tabs.map(t => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 7, padding: '9px 18px',
              fontWeight: tab === t.id ? 700 : 500, fontSize: 14, border: 'none', background: 'none',
              cursor: 'pointer', color: tab === t.id ? '#6B3FDB' : '#6b7280',
              borderBottom: tab === t.id ? '2px solid #6B3FDB' : '2px solid transparent', marginBottom: -2,
            }}>
            <t.icon size={15} /> {t.label}
          </button>
        ))}
      </div>

      {/* ── TAB: Create ── */}
      {tab === 'create' && (
        <div style={{ display: 'flex', gap: 24, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          {/* Form */}
          <div style={{ flex: '1 1 520px', minWidth: 0, background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 14, padding: 24 }}>
            {/* Type selector */}
            <label style={labelStyle}>What should this QR code share?</label>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10, marginBottom: 20 }}>
              {QR_TYPES.map(t => (
                <button key={t.id} type="button" aria-pressed={qrType === t.id} onClick={() => { setQrType(t.id); setCreated(null); }}
                  style={{
                    textAlign: 'left', padding: '12px 14px', borderRadius: 10, cursor: 'pointer',
                    border: `2px solid ${qrType === t.id ? '#6B3FDB' : BORDER}`,
                    background: qrType === t.id ? '#f5f3ff' : '#fff',
                  }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 13.5, color: qrType === t.id ? '#6B3FDB' : '#374151' }}>
                    <t.icon size={16} /> {t.label}
                  </div>
                  <div style={{ fontSize: 11.5, color: '#9ca3af', marginTop: 4, lineHeight: 1.4 }}>{t.hint}</div>
                </button>
              ))}
            </div>

            {/* Common fields */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 14, marginBottom: 14 }}>
              <div>
                <label style={labelStyle}>Title *</label>
                <input style={inputStyle} value={title} maxLength={255} onChange={e => setTitle(e.target.value)}
                  placeholder="e.g. HVDC Product Manual, My Visiting Card" />
              </div>
              <div>
                <label style={labelStyle}>Created For (optional)</label>
                <RecipientPicker type={recType} setType={setRecType} name={recipient} setName={setRecipient} />
              </div>
            </div>

            {/* Type-specific payload */}
            {qrType === 'file' && (
              <div style={{ marginBottom: 14 }}>
                <label style={labelStyle}>File to share * <span style={{ fontWeight: 400, color: '#9ca3af' }}>(PDF, image, Office, ZIP, CAD — max 25 MB; web pages and programs are blocked)</span></label>
                <input ref={fileInputRef} type="file" accept={FILE_ACCEPT} onChange={e => setFile(e.target.files?.[0] || null)}
                  style={{ ...inputStyle, padding: 8 }} />
                {file && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 6 }}>{file.name} · {fmtSize(file.size)}</div>}
              </div>
            )}
            {qrType === 'url' && (
              <div style={{ marginBottom: 14 }}>
                <label style={labelStyle}>Link *</label>
                <input style={inputStyle} type="url" value={targetUrl} onChange={e => setTargetUrl(e.target.value)}
                  placeholder="https://…" />
              </div>
            )}
            {qrType === 'text' && (
              <div style={{ marginBottom: 14 }}>
                <label style={labelStyle}>Text *</label>
                <textarea style={{ ...inputStyle, minHeight: 90, resize: 'vertical' }} value={contentText}
                  onChange={e => setContentText(e.target.value)} placeholder="The message shown when scanned…" />
              </div>
            )}
            {qrType === 'vcard' && <div style={{ marginBottom: 14 }}><VcardFields vcard={vcard} setVcard={setVcard} /></div>}

            {/* Style options */}
            <div style={{ borderTop: `1px solid ${BORDER}`, paddingTop: 16, marginTop: 4 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 14 }}>
                <div><StylePicker fg={fgColor} setFg={setFgColor} withLogo={withLogo} setWithLogo={setWithLogo} /></div>
                <div>
                  <label style={labelStyle}>Expiry (optional)</label>
                  <input type="datetime-local" style={inputStyle} value={expiresAt} min={nowLocal()} onChange={e => setExpiresAt(e.target.value)} />
                  <div style={{ fontSize: 11.5, color: '#9ca3af', marginTop: 4 }}>After this the QR shows “expired”. You can change it later.</div>
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 10, marginTop: 20, flexWrap: 'wrap' }}>
              <button className="pulse-btn-primary" onClick={handleCreate} disabled={creating}
                style={{ opacity: creating ? 0.6 : 1 }}>
                {creating ? 'Generating…' : 'Generate QR Code'}
              </button>
              <button className="pulse-btn-secondary" onClick={resetForm} disabled={creating}>
                {created ? 'Create Another' : 'Clear Form'}
              </button>
            </div>
          </div>

          {/* Preview / result */}
          <div style={{ flex: '1 1 300px', maxWidth: 420, background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 14, padding: 20, textAlign: 'center', position: 'sticky', top: 16 }}>
            {created ? (
              <>
                <div style={{ fontWeight: 800, fontSize: 15, color: '#15803d', marginBottom: 4 }}>✓ QR Code Ready</div>
                <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 12 }}>{created.title}</div>
                <canvas ref={resultRef} style={{ width: 260, height: 260, maxWidth: '100%', border: `1px solid ${BORDER}`, borderRadius: 12 }} />
                <div style={{ display: 'flex', gap: 8, justifyContent: 'center', marginTop: 14, flexWrap: 'wrap' }}>
                  <button className="pulse-btn-primary" onClick={() => downloadQrPng(created, created.title)}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Download size={14} /> Download PNG
                  </button>
                  <button className="pulse-btn-secondary" onClick={() => copyLink(created.share_token)}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Copy size={14} /> Copy Link
                  </button>
                  <a className="pulse-btn-secondary" href={shareUrl(created.share_token)} target="_blank" rel="noopener noreferrer"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, textDecoration: 'none' }}>
                    <ExternalLink size={14} /> Test
                  </a>
                </div>
                <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 12, wordBreak: 'break-all' }}>{shareUrl(created.share_token)}</div>
                <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 6 }}>“Test” counts as a scan.</div>
              </>
            ) : (
              <>
                <div style={{ fontWeight: 700, fontSize: 14, color: '#374151', marginBottom: 12 }}>Style Preview</div>
                <canvas ref={previewRef} style={{ width: 240, height: 240, maxWidth: '100%', border: `1px solid ${BORDER}`, borderRadius: 12 }} />
                <p style={{ fontSize: 12, color: '#9ca3af', marginTop: 12 }}>
                  The final QR is generated after you click <b>Generate QR Code</b>.
                </p>
              </>
            )}
          </div>
        </div>
      )}

      {/* ── TAB: My QR Codes ── */}
      {tab === 'mine' && (
        <>
          {renderFilters(fMine, setFMine, mine, mineShown, false)}
          {renderTable(mineShown, mine.length, false)}
        </>
      )}

      {/* ── TAB: All / Team QR Codes ── */}
      {tab === 'all' && wide && (
        <>
          {!access.full && (
            <div style={{ fontSize: 12.5, color: '#6b7280', marginBottom: 10 }}>Showing QR codes made by you and the people who report to you.</div>
          )}
          {renderFilters(fAll, setFAll, all, allShown, true)}
          {renderTable(allShown, all.length, true)}
        </>
      )}

      {/* ── TAB: Analytics ── */}
      {tab === 'stats' && wide && (
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
            <select value={days} onChange={e => setDays(e.target.value)} aria-label="Period"
              style={{ ...inputStyle, width: 170, padding: '7px 10px', fontSize: 13 }}>
              {PERIODS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
            <span style={{ fontSize: 12, color: '#6b7280' }}>
              Period applies to the scan trend. Totals are all-time{access.full ? ' for the company' : ' for you and your team'}.
            </span>
          </div>

          {/* KPI band */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 14, marginBottom: 20 }}>
            {[
              ['Total QR Codes', stats?.totals?.total_codes],
              ['Active', stats?.totals?.active_codes],
              ['Expired', stats?.totals?.expired_codes],
              ['Total Scans', stats?.totals?.total_scans],
              ['Employees Creating', stats?.totals?.creators],
            ].map(([lbl, val]) => (
              <div key={lbl} style={{ background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 12, padding: '16px 18px' }}>
                <div style={{ fontSize: 12, color: '#6b7280', fontWeight: 600 }}>{lbl}</div>
                <div style={{ fontSize: 26, fontWeight: 800, color: '#1f2937', marginTop: 4 }}>{loading ? '…' : (val ?? 0)}</div>
              </div>
            ))}
          </div>

          <VizCard title="Scans per Day" icon={<ScanLine size={15} />} loading={loading}
            subtitle={PERIODS.find(p => p.value === days)?.label}
            empty={!dailyData.some(d => d.value > 0)} emptyText="No scans in this period" style={{ marginBottom: 16 }}>
            <TrendArea data={dailyData} name="Scans" height={220} />
          </VizCard>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16 }}>
            <VizCard title="QR Codes by Employee" icon={<Users size={15} />} loading={loading}
              empty={!stats?.by_creator?.length} emptyText="No QR codes created yet">
              <HBarList
                data={(stats?.by_creator || []).map(c => ({
                  name: `${c.creator_name || 'Unknown'}${c.creator_office_id ? ` (${c.creator_office_id})` : ''}`,
                  value: c.codes,
                }))}
                max={10}
              />
            </VizCard>

            <VizCard title="By Type" icon={<QrCode size={15} />} loading={loading}
              empty={!stats?.by_type?.length} emptyText="No QR codes yet">
              <Donut
                data={(stats?.by_type || []).map(t => ({ name: TYPE_BADGE[t.qr_type]?.label || t.qr_type, value: t.codes }))}
                centerLabel="Codes" centerValue={stats?.totals?.total_codes ?? 0}
              />
              <DonutLegend data={(stats?.by_type || []).map(t => ({ name: TYPE_BADGE[t.qr_type]?.label || t.qr_type, value: t.codes }))} />
            </VizCard>

            <VizCard title="Scans by Recipient" icon={<Users size={15} />} loading={loading}
              empty={!stats?.by_recipient?.length} emptyText="No QR codes yet">
              <HBarList data={(stats?.by_recipient || []).map(r => ({ name: cap(r.recipient_type), value: r.scans }))} max={6} />
            </VizCard>

            <VizCard title="Most Scanned" icon={<ScanLine size={15} />} loading={loading}
              empty={!stats?.top_scanned?.length} emptyText="No scans recorded yet">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {(stats?.top_scanned || []).map(t => (
                  <div key={t.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: 13, color: '#1f2937', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.title}</div>
                      <div style={{ fontSize: 11, color: '#9ca3af' }}>{t.creator_name || '—'} · {fmtDate(t.last_scanned_at)}</div>
                    </div>
                    <span style={{ fontWeight: 800, color: '#6B3FDB', fontSize: 15, flexShrink: 0 }}>{t.scan_count}</span>
                  </div>
                ))}
              </div>
            </VizCard>
          </div>
        </div>
      )}

      {/* Record dialog — any row opens this */}
      {openRec && (() => {
        const r = openRec.record;
        const scans = openRec.scans;
        return (
          <RecordDialog title={r.title} badge={<Badge b={STATUS_BADGE[statusOf(r)]} />}
            subtitle={`${TYPE_BADGE[r.qr_type]?.label || ''} QR · created ${fmtDate(r.created_at)}`}
            width={720} fields={recordFields(r)} onClose={() => setOpenRec(null)}
            actions={<>
              <button className="pulse-btn-secondary" onClick={() => downloadQrPng(r, r.title)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Download size={14} /> PNG</button>
              <button className="pulse-btn-secondary" onClick={() => copyLink(r.share_token)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Copy size={14} /> Copy Link</button>
              <button className="pulse-btn-secondary" onClick={() => toggleActive(r)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Power size={14} /> {r.is_active ? 'Deactivate' : 'Reactivate'}</button>
              {r.can_edit && <button className="pulse-btn-secondary" onClick={() => setConfirmDel(r)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: '#dc2626' }}><Trash2 size={14} /> Delete</button>}
              {r.can_edit && <button className="pulse-btn-primary" onClick={() => setEditRec(r)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Pencil size={14} /> Edit</button>}
            </>}>
            <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              <QrThumb record={r} size={160} />
              <div style={{ flex: '1 1 320px', minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8, gap: 8 }}>
                  <div style={{ fontWeight: 700, fontSize: 14, color: '#1f2937' }}>
                    Scan Log {scans && <span style={{ fontWeight: 500, color: '#6b7280', fontSize: 12 }}>· {scans.length} shown</span>}
                  </div>
                  {scans?.length > 0 && (
                    <button className="pulse-btn-secondary" style={{ fontSize: 12, padding: '4px 10px' }}
                      onClick={() => downloadCsv(`qr-scans-${r.id}.csv`, ['When', 'IP', 'Device'], scans.map(s => [fmtDate(s.scanned_at), s.ip || '', s.user_agent || '']))}>
                      Export
                    </button>
                  )}
                </div>
                {scans == null ? (
                  <div style={{ padding: 18, color: '#9ca3af', fontSize: 13 }}>Loading…</div>
                ) : scans.length === 0 ? (
                  <div style={{ padding: 18, color: '#9ca3af', fontSize: 13 }}>Nobody has scanned this QR code yet.</div>
                ) : (
                  <div style={{ maxHeight: 240, overflowY: 'auto', border: `1px solid ${BORDER}`, borderRadius: 8 }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                      <thead>
                        <tr style={{ background: '#f5f3ff', position: 'sticky', top: 0 }}>
                          {['When', 'IP', 'Device'].map(h => (
                            <th key={h} style={{ padding: '7px 10px', textAlign: 'left', fontWeight: 700, color: '#374151' }}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {scans.map(s => (
                          <tr key={s.id} style={{ borderTop: `1px solid ${BORDER}` }}>
                            <td style={{ padding: '7px 10px', whiteSpace: 'nowrap' }}>{fmtDate(s.scanned_at)}</td>
                            <td style={{ padding: '7px 10px', color: '#6b7280' }}>{s.ip || '—'}</td>
                            <td style={{ padding: '7px 10px', color: '#6b7280', fontSize: 11.5 }} title={s.user_agent || ''}>{(s.user_agent || '—').slice(0, 70)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          </RecordDialog>
        );
      })()}

      {editRec && (
        <EditDialog record={editRec} onClose={() => setEditRec(null)}
          onSaved={rec => { replaceRow(rec); setEditRec(null); }} />
      )}

      <ConfirmDialog
        open={!!confirmDel}
        variant="danger"
        title="Delete QR code?"
        message={confirmDel ? `"${confirmDel.title}" will stop working immediately — anyone scanning it will see an error. This cannot be undone. (To pause it instead, use Deactivate.)` : ''}
        confirmLabel="Delete"
        onConfirm={doDelete}
        onCancel={() => setConfirmDel(null)}
      />
    </PageShell>
  );
}

const iconBtn = {
  background: 'none', border: 'none', cursor: 'pointer', padding: '5px 6px',
  color: '#6B3FDB', borderRadius: 6, verticalAlign: 'middle',
};
