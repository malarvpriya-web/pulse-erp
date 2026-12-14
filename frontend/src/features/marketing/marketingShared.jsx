/**
 * marketingShared.jsx — what every Marketing page shares (8 Dec 26).
 *
 * - The vocabularies. Pages used to offer one list (email / social …) while the
 *   rows held another (Standard / Routine …), so type chips and priority
 *   filters matched nothing. These lists match the server's
 *   (marketing.routes.js CAMPAIGN_TYPES …). A row that still holds an older
 *   value keeps it: withCurrent() adds it to that row's dropdown.
 * - useMarketingAccess(): view-only users saw Add / Edit / Delete everywhere
 *   except Settings, and got an error on click. Buttons now follow the same
 *   rules the server applies — the Marketing grant per action, plus Page
 *   Access "View only" for the Marketing section.
 * - CSV out (downloadCsv) and in (parseCsv) for every list.
 * - MkShell: a page rendered as a hub tab gets `embedded` and must not draw a
 *   second PageShell (a nested shell steals clicks), so its header actions
 *   become a toolbar row instead.
 * - The page kit (8 Dec 26 — "same format as the other modules"): Filters,
 *   MkTable (click a row to open it), Badge, FormDialog / Field (forms in the
 *   shared RecordDialog), Action (hero button or toolbar button). Styles in
 *   marketing.css mirror the Timesheet / Procurement pages; pages carry no
 *   hand-written inline layout any more.
 */
import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import api from '@/services/api/client';
import { useAuth } from '@/context/AuthContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import { PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import './marketing.css';

export const CAMPAIGN_TYPES = ['email', 'social', 'event', 'content', 'paid', 'referral', 'trade_show', 'webinar'];
export const CAMPAIGN_STATUSES = ['draft', 'active', 'paused', 'completed', 'cancelled'];
export const DELIVERABLE_TYPES = ['email', 'social_post', 'blog', 'ad', 'video', 'brochure', 'case_study', 'presentation'];
export const PRIORITIES = ['low', 'medium', 'high', 'critical'];

/** 'social_post' → 'Social post' */
export const label = (v) => {
  const s = String(v ?? '').replace(/_/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
};

/** The standard list, plus the value a row already holds if it is not on it. */
export const withCurrent = (list, current) =>
  (current && !list.includes(current) ? [...list, current] : list);

/** The standard list plus every value seen in the data (for filter chips). */
export const withSeen = (list, values) => [...new Set([...list, ...values.filter(Boolean)])];

export function useMarketingAccess() {
  const { hasPermission, role } = useAuth();
  const { readOnly } = usePageAccess();
  const admin = role === 'super_admin' || role === 'admin';
  const allowed = (action) => !readOnly && (admin || (typeof hasPermission === 'function' && hasPermission('marketing', action)));
  return { readOnly, canAdd: allowed('add'), canEdit: allowed('edit'), canDelete: allowed('delete') };
}

/** Download rows as CSV. cols: [{ key, label, get? }] */
export function downloadCsv(filename, cols, rows) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.map(c => esc(c.label)).join(',')]
    .concat(rows.map(r => cols.map(c => esc(c.get ? c.get(r) : r[c.key])).join(',')));
  // BOM so Excel opens ₹ and Indian names correctly.
  const url = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Parse CSV text into objects keyed by lower-cased header. Handles quotes. */
export function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  const src = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some(c => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some(c => c.trim() !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map(h => h.trim().toLowerCase());
  return rows.slice(1).map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

export const today = () => new Date().toLocaleDateString('en-CA');

const EmbeddedCtx = createContext(false);

/**
 * The page frame. Standalone: PageShell + hero (actions in the hero, like every
 * other module). As a hub tab (`embedded`): the hub already draws the hero, so
 * the actions sit in a toolbar row above the filters.
 */
export function MkShell({ embedded, icon, title, subtitle, actions, readOnly, children }) {
  if (embedded) {
    return (
      <EmbeddedCtx.Provider value>
        {(actions || subtitle) && (
          <div className="mk-toolbar">
            <div className="mk-toolbar-note">{subtitle}</div>
            {actions}
          </div>
        )}
        {readOnly && <ReadOnlyBanner />}
        {children}
      </EmbeddedCtx.Provider>
    );
  }
  return (
    <PageShell dock={<PageHero icon={icon} eyebrow="Marketing" title={title} subtitle={subtitle} actions={actions} />}>
      {readOnly && <ReadOnlyBanner />}
      {children}
    </PageShell>
  );
}

/** A header action: hero button on a page, toolbar button inside a hub tab. */
export function Action({ icon: Icon, children, primary, title, onClick, disabled, iconOnly }) {
  const embedded = useContext(EmbeddedCtx);
  const cls = embedded
    ? `mk-btn ${primary ? 'mk-btn--primary' : 'mk-btn--ghost'}`
    : `plh-cta${primary ? '' : ' plh-cta--ghost'}${iconOnly ? ' plh-cta--icon' : ''}`;
  return (
    <button type="button" className={cls} title={title} aria-label={iconOnly ? title : undefined} onClick={onClick} disabled={disabled}>
      {Icon && <Icon size={14} />}{!iconOnly && children}
    </button>
  );
}

/** The filter row (white card). Children: <label>Name<select/></label>. */
export const Filters = ({ children }) => <div className="mk-filters">{children}</div>;
export const Spacer = () => <span className="mk-spacer" />;

/** Status / stage colours, one place. */
const TONE = {
  draft: 'muted', pending: 'muted', targeted: 'muted', cancelled: 'muted', low: 'muted', inactive: 'muted',
  active: 'ok', completed: 'ok', delivered: 'ok', approved: 'ok', qualified: 'ok', converted: 'ok', enquiry_created: 'ok',
  in_progress: 'info', contacted: 'info', submitted: 'warn', medium: 'purple', interested: 'purple',
  paused: 'warn', high: 'warn', overdue: 'bad', rejected: 'bad', critical: 'bad', lost: 'bad', not_interested: 'bad',
};
export function Badge({ value, text, tone }) {
  if (value == null && !text) return <span className="mk-muted">—</span>;
  return <span className={`mk-badge mk-badge--${tone || TONE[value] || 'muted'}`}>{text || label(value)}</span>;
}

/**
 * The list table. cols: [{ label, get: row => node, num, nowrap, clip, strong }].
 * onOpen(row) makes each row open on click (the app-wide rule since 11-26).
 */
export function MkTable({ cols, rows, onOpen, loading, error, empty, emptyActions, rowKey = 'id', dim, foot, title, headRight }) {
  let body;
  if (loading) body = <div className="mk-empty">Loading…</div>;
  else if (error) body = <div className="mk-empty" role="alert">{error}</div>;
  else if (!rows.length) body = (
    <div className="mk-empty"><p>{empty || 'Nothing to show.'}</p>{emptyActions && <div className="mk-empty-actions">{emptyActions}</div>}</div>
  );
  else body = (
    <div className="mk-table-wrap">
      <table className="mk-table">
        <thead><tr>{cols.map((c, i) => <th key={i} className={c.num ? 'num' : undefined}>{c.label}</th>)}</tr></thead>
        <tbody>
          {rows.map((r, ri) => {
            const cls = ['mk-row', dim?.(r) ? 'mk-row-dim' : ''].filter(Boolean).join(' ');
            const open = onOpen ? rowOpen(() => onOpen(r), undefined, cls) : { className: cls };
            return (
              <tr key={r[rowKey] ?? ri} {...open}>
                {cols.map((c, ci) => (
                  <td key={ci} className={[c.num && 'num', c.nowrap && 'nowrap', c.clip && 'clip', c.strong && 'strong'].filter(Boolean).join(' ') || undefined}>
                    {c.get ? c.get(r) : (r[c.key] ?? '—')}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
        {foot && <tfoot><tr>{foot.map((f, i) => <td key={i} className={cols[i]?.num ? 'num' : undefined}>{f}</td>)}</tr></tfoot>}
      </table>
    </div>
  );
  return (
    <div className="mk-card">
      {title && <div className="mk-card-head"><span>{title}</span>{headRight}</div>}
      {body}
    </div>
  );
}

/** A form in the shared centred dialog. `readOnly` shows it without Save. */
export function FormDialog({ title, subtitle, badge, onClose, onSave, saving, readOnly, saveLabel = 'Save', extra, children, width = 640 }) {
  return (
    <RecordDialog title={title} subtitle={subtitle} badge={badge} fields={[]} onClose={onClose} width={width}
      actions={<>
        {extra}
        <button type="button" className="pulse-btn-secondary" onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</button>
        {!readOnly && <button type="button" className="pulse-btn-primary" disabled={saving} onClick={onSave}>{saving ? 'Saving…' : saveLabel}</button>}
      </>}>
      <form className="mk-form" onSubmit={e => { e.preventDefault(); if (!readOnly) onSave(); }}>
        <fieldset disabled={readOnly} style={{ display: 'contents', border: 0, padding: 0, margin: 0 }}>{children}</fieldset>
      </form>
    </RecordDialog>
  );
}

export function Field({ label: text, required, full, hint, children }) {
  return (
    <label className={`mk-field${full ? ' mk-field--full' : ''}`}>
      <span>{text}{required ? ' *' : ''}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

/** Indian money in lakhs / crores, as the other dashboards show it. */
export const fmtL = (n) => {
  const v = Number(n) || 0;
  if (Math.abs(v) >= 1e7) return `₹${(v / 1e7).toFixed(2)} Cr`;
  if (Math.abs(v) >= 1e5) return `₹${(v / 1e5).toFixed(2)} L`;
  return `₹${v.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
};

/** 'YYYY-MM-DD…' → '12 Aug 26' (DD Mon YY, the app standard). */
export const fmtD = (d) => {
  if (!d) return '—';
  const [y, m, day] = String(d).slice(0, 10).split('-').map(Number);
  if (!y) return '—';
  return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'UTC' });
};
export const d10 = (d) => (d ? String(d).slice(0, 10) : '');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Month picker for month-based pages (Team Performance, Campaign Hours).
 * Last 24 months; months that have marketing work are marked, and `latest` is
 * the index of the most recent one so an empty month can offer a jump to it.
 */
export function useWorkMonths() {
  const opts = useMemo(() => {
    const now = new Date();
    return Array.from({ length: 24 }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      return { month: d.getMonth() + 1, year: d.getFullYear(), label: `${MONTHS[d.getMonth()]} ${d.getFullYear()}` };
    });
  }, []);
  const [idx, setIdx] = useState(0);
  const [work, setWork] = useState([]);
  useEffect(() => {
    api.get('/marketing/work-months').then(r => setWork(Array.isArray(r.data) ? r.data : [])).catch(() => setWork([]));
  }, []);
  const has = (o) => work.some(w => w.year === o.year && w.month === o.month);
  const latest = opts.findIndex(has);
  return { opts, idx, setIdx, latest, has };
}
