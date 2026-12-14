/**
 * crmShared.jsx — what the rebuilt CRM pages share (8 Dec 26).
 *
 * Same page kit as Marketing (marketingShared.jsx: table where every row
 * opens, filter row, badges, centred form dialog) so CRM screens look and
 * behave like the other modules. Adds:
 *   - useCrmAccess(): Add / Edit / Delete follow the CRM grant per action and
 *     Page Access "View only" — six CRM screens used to show edit buttons to
 *     view-only users and fail on click.
 *   - CrmShell: standalone page (PageShell + hero) or hub tab (toolbar only —
 *     a nested PageShell steals clicks).
 *   - toLocalInput / fromLocalInput: <input type="datetime-local"> in the
 *     viewer's own time. toISOString() gave UTC, so every save of an activity
 *     moved it 5 h 30 m.
 */
import { createContext, useContext } from 'react';
import { useAuth } from '@/context/AuthContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import { PageHero, PageShell } from '@/components/pulse-ui';
import {
  Filters, Spacer, Badge, MkTable, FormDialog, Field, fmtL, fmtD, d10, downloadCsv, label, withCurrent, today,
} from '@/features/marketing/marketingShared';

export { Filters, Spacer, Badge, MkTable, FormDialog, Field, fmtL, fmtD, d10, downloadCsv, label, withCurrent, today };

export function useCrmAccess(module = 'crm') {
  const { hasPermission, role } = useAuth();
  const { readOnly } = usePageAccess();
  const admin = role === 'super_admin' || role === 'admin';
  const allowed = (action) => !readOnly && (admin || (typeof hasPermission === 'function' && hasPermission(module, action)));
  return { readOnly, canAdd: allowed('add'), canEdit: allowed('edit'), canDelete: allowed('delete') };
}

const Embedded = createContext(false);
export const useEmbedded = () => useContext(Embedded);

/** A header action: hero button on a page, toolbar button inside a hub tab. */
export function Action({ icon: Icon, children, primary, title, onClick, disabled }) {
  const embedded = useContext(Embedded);
  const cls = embedded ? `mk-btn ${primary ? 'mk-btn--primary' : 'mk-btn--ghost'}` : `plh-cta${primary ? '' : ' plh-cta--ghost'}`;
  return (
    <button type="button" className={cls} title={title} onClick={onClick} disabled={disabled}>
      {Icon && <Icon size={14} />}{children}
    </button>
  );
}

export function CrmShell({ embedded, icon, title, subtitle, actions, readOnly, eyebrow = 'CRM', children }) {
  if (embedded) {
    return (
      <Embedded.Provider value>
        {(actions || subtitle) && (
          <div className="mk-toolbar">
            <div className="mk-toolbar-note">{subtitle}</div>
            {actions}
          </div>
        )}
        {readOnly && <ReadOnlyBanner />}
        {children}
      </Embedded.Provider>
    );
  }
  return (
    <PageShell dock={<PageHero icon={icon} eyebrow={eyebrow} title={title} subtitle={subtitle} actions={actions} />}>
      {readOnly && <ReadOnlyBanner />}
      {children}
    </PageShell>
  );
}

/** ISO / Date → 'YYYY-MM-DDTHH:mm' in the viewer's local time (for datetime-local). */
export function toLocalInput(v) {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** 'YYYY-MM-DDTHH:mm' (local) → ISO with the offset, so the server stores the moment meant. */
export function fromLocalInput(s) {
  if (!s) return null;
  const d = new Date(s);            // a datetime-local string parses as LOCAL time
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
/** '12 Aug 26, 10:30' */
export function fmtDT(v) {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })}, ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
}
export const errText = (e, fallback) => e?.response?.data?.error || e?.response?.data?.message || fallback;

/** Small pager under a list. */
export function Pager({ page, pages, total, onPage }) {
  if (pages <= 1) return null;
  return (
    <div className="mk-pager" style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'flex-end', padding: '10px 4px' }}>
      <span className="mk-muted">{total} in all · page {page} of {pages}</span>
      <button type="button" className="mk-btn mk-btn--ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</button>
      <button type="button" className="mk-btn mk-btn--ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>Next</button>
    </div>
  );
}
