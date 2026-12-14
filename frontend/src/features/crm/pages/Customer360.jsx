// frontend/src/features/crm/pages/Customer360.jsx
// Customer 360° Command Center — 17 sections, CEO traceability test
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  LayoutDashboard, Users, TrendingUp, Gavel, FileText, Package, Building2, Settings2,
  Factory, ShieldCheck, Rocket, LifeBuoy, RefreshCw, IndianRupee, Plane, FolderOpen,
  History, Target, Lightbulb, FilePlus, Ticket, Wallet, Briefcase, HeartPulse,
  ChevronRight, AlertTriangle, CheckCircle2, Search,
} from 'lucide-react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell,
  PieChart, Pie, Legend,
} from 'recharts';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { PageHero, PageShell, Stat, StatBand } from '@/components/pulse-ui';
import './Customer360.css';
import AccountTeamPanel from '../components/AccountTeamPanel';

// ── Action Button Component ────────────────────────────────────────────────────
// One look for every quick action. They used to be six different outline
// colours, which read as six different kinds of thing.
function ActionBtn({ icon: Icon, label, onClick, disabled, title }) {
  return (
    <button type="button" className="c360-action" onClick={onClick} disabled={disabled} title={title}>
      {Icon && <Icon size={14} aria-hidden="true" />}{label}
    </button>
  );
}

const navigateTo = page =>
  window.dispatchEvent(new CustomEvent('pulse:navigate', { detail: { page } }));

// ── Formatters ─────────────────────────────────────────────────────────────────
const fmtINR = n => {
  const v = parseFloat(n || 0);
  if (v >= 10000000) return `₹${(v / 10000000).toFixed(2)} Cr`;
  if (v >= 100000)   return `₹${(v / 100000).toFixed(2)} L`;
  if (v >= 1000)     return `₹${(v / 1000).toFixed(1)}K`;
  return `₹${v.toLocaleString('en-IN')}`;
};

const fmtDate = d => {
  if (!d) return '—';
  const dt = new Date(d);
  if (isNaN(dt)) return d;
  return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
};

const fmtDays = n => {
  if (!n && n !== 0) return '—';
  return `${n}d`;
};

// Unit prices need the exact figure — fmtINR's Cr/L/K abbreviation rounds
// ₹1,250.50 to "₹1.3K" and would make two different prices look identical.
const fmtRs = v => (v == null || v === '' || isNaN(parseFloat(v)))
  ? '—' : `₹${parseFloat(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
// Quantities are counts, not money — fmtINR would stamp a rupee sign on them.
const fmtQty = v => (v == null || v === '' || isNaN(parseFloat(v)))
  ? '—' : parseFloat(v).toLocaleString('en-IN', { maximumFractionDigits: 3 });

// ── Design tokens ──────────────────────────────────────────────────────────────
const C = {
  primary:   '#6B3FDB',
  green:     '#16a34a',
  red:       '#dc2626',
  amber:     '#6d28d9',
  blue:      '#2563eb',
  light:     '#f5f3ff',
  border:    '#e9e4ff',
  card:      { background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12 },
  surface:   '#f8f7fd',
};

const STAGE_COLORS = {
  qualification: '#6b7280',
  proposal:      '#2563eb',
  negotiation:   '#6d28d9',
  won:           '#16a34a',
  lost:          '#dc2626',
};

const STATUS_BADGE = {
  paid:       { bg: '#dcfce7', color: '#16a34a' },
  active:     { bg: '#dcfce7', color: '#16a34a' },
  completed:  { bg: '#dcfce7', color: '#16a34a' },
  won:        { bg: '#dcfce7', color: '#16a34a' },
  resolved:   { bg: '#dcfce7', color: '#16a34a' },
  accepted:   { bg: '#dcfce7', color: '#16a34a' },
  overdue:    { bg: '#fee2e2', color: '#dc2626' },
  lost:       { bg: '#fee2e2', color: '#dc2626' },
  critical:   { bg: '#fee2e2', color: '#dc2626' },
  cancelled:  { bg: '#fee2e2', color: '#dc2626' },
  expired:    { bg: '#fee2e2', color: '#dc2626' },
  pending:    { bg: '#ede9fe', color: '#5b21b6' },
  open:       { bg: '#ede9fe', color: '#5b21b6' },
  sent:       { bg: '#ede9fe', color: '#6B3FDB' },
  draft:      { bg: '#f3f4f6', color: '#374151' },
  planning:   { bg: '#dbeafe', color: '#2563eb' },
  processing: { bg: '#dbeafe', color: '#2563eb' },
  'in_progress': { bg: '#dbeafe', color: '#2563eb' },
  'on_hold':  { bg: '#ede9fe', color: '#5b21b6' },
};

function Badge({ status }) {
  const s = STATUS_BADGE[(status || '').toLowerCase()] || { bg: '#f3f4f6', color: '#374151' };
  return (
    <span style={{
      padding: '2px 9px', borderRadius: 20, fontSize: 11, fontWeight: 600,
      background: s.bg, color: s.color, textTransform: 'capitalize', whiteSpace: 'nowrap',
    }}>
      {(status || '').replace(/_/g, ' ')}
    </span>
  );
}

// ── Reusable primitives ────────────────────────────────────────────────────────
function Card({ children, style = {} }) {
  return <div style={{ ...C.card, ...style }}>{children}</div>;
}

function SectionHeader({ title, count, color = C.primary, extra }) {
  return (
    <div style={{
      padding: '14px 18px', borderBottom: '1px solid #f0f0f4',
      display: 'flex', alignItems: 'center', gap: 10,
    }}>
      <span style={{ fontSize: 14, fontWeight: 700, color: '#111827' }}>{title}</span>
      {count != null && (
        <span style={{
          background: color, color: '#fff', borderRadius: 20,
          fontSize: 11, fontWeight: 700, padding: '1px 8px',
        }}>{count}</span>
      )}
      {extra && <span style={{ marginLeft: 'auto', fontSize: 12, color: '#6b7280', fontWeight: 600 }}>{extra}</span>}
    </div>
  );
}

function KpiCard({ label, value, sub, color = '#111827', bg = '#fff' }) {
  // Delegates to the design-system card so this page's KPIs match every other
  // page's. Signature unchanged, so no call site needed editing.
  return <Stat label={label} value={value} sub={sub} color={color} bg={bg} />;
}

// A failed section must not render as an empty one — "no rows" and "the query
// broke" are different claims (see project_reports_module_data_integrity_audit).
function ErrorBox({ msg }) {
  return (
    <div style={{ background: '#fee2e2', color: C.red, borderRadius: 8, padding: '10px 16px', fontSize: 13, fontWeight: 600 }}>
      {msg}
    </div>
  );
}

function EmptyState({ icon = '📭', msg = 'No data available' }) {
  return (
    <div style={{ padding: '36px 20px', textAlign: 'center', color: '#9ca3af', fontSize: 13 }}>
      <div style={{ fontSize: 32, marginBottom: 8 }}>{icon}</div>
      {msg}
    </div>
  );
}

function Table({ headers, rows, emptyMsg }) {
  if (!rows || !rows.length) return <EmptyState msg={emptyMsg || 'No records found'} />;
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr style={{ background: '#fafafa' }}>
            {headers.map(h => (
              <th key={h} style={{
                padding: '8px 14px', fontSize: 11, fontWeight: 700,
                color: '#6b7280', textAlign: 'left', textTransform: 'uppercase',
                borderBottom: '1px solid #f0f0f4', whiteSpace: 'nowrap',
              }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>{rows}</tbody>
      </table>
    </div>
  );
}

function TD({ children, bold, primary }) {
  return (
    <td style={{
      padding: '9px 14px', fontSize: 12,
      color: primary ? C.primary : bold ? '#111827' : '#374151',
      fontWeight: bold || primary ? 700 : 400,
      borderBottom: '1px solid #f8f8fc',
    }}>
      {children}
    </td>
  );
}

// ── Customer Dropdown ─────────────────────────────────────────────────────────
// A click-to-open dropdown, not a blind search box. It used to render nothing
// until you typed, so the customer list was invisible: you had to already know a
// name to get anywhere, and there was no way to browse. Every other picker in the
// app (Vendor 360, Project 360, the HR selects) shows its list up front, so this
// one now does too — the list loads once, clicking the field drops it open, and
// typing narrows it (still hitting the server, which also matches GSTIN and
// reaches past the 200 rows the list holds).
function CustomerCombobox({ selected, onSelect, onClear }) {
  const [query, setQuery]     = useState('');
  const [all, setAll]         = useState([]);
  const [results, setRes]     = useState(null);   // server hits for `query`; null = local filter only
  const [busy, setBusy]       = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [open, setOpen]       = useState(false);
  const [active, setActive]   = useState(0);
  const inputRef = useRef(null);
  const boxRef   = useRef(null);
  const listRef  = useRef(null);
  const timer    = useRef(null);

  // The whole list, once, so opening the dropdown is instant.
  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    api.get('/crm/parties')
      .then(r => { if (!cancelled) setAll(Array.isArray(r.data) ? r.data : []); })
      .catch(() => { if (!cancelled) setLoadErr('Could not load the customer list'); })
      .finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, []);

  // Typing still searches server-side: the list above is capped at 200 rows and
  // a local filter cannot see a customer that never came down.
  useEffect(() => {
    const term = query.trim();
    if (!term) { setRes(null); return; }
    clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      setBusy(true);
      try {
        const r = await api.get(`/crm/parties?search=${encodeURIComponent(term)}`);
        setRes(Array.isArray(r.data) ? r.data : []);
      } catch { setRes(null); }
      setBusy(false);
    }, 300);
    return () => clearTimeout(timer.current);
  }, [query]);

  const q = query.trim().toLowerCase();
  const options = useMemo(() => {
    if (!q) return all;
    const local = all.filter(p =>
      `${p.name || ''} ${p.gstin || ''} ${p.city || ''} ${p.state || ''}`.toLowerCase().includes(q));
    if (!results) return local;
    const seen = new Set(local.map(p => String(p.id)));
    return [...local, ...results.filter(p => !seen.has(String(p.id)))]
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  }, [q, all, results]);

  // Close on an outside click. A blur timeout could not tell the caret and the
  // clear button apart from the world outside the control.
  useEffect(() => {
    if (!open) return;
    function onDocDown(e) { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); }
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [open]);

  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);
  useEffect(() => { setActive(0); }, [q, open]);
  useEffect(() => {
    if (open) listRef.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  function pick(p) { onSelect(p); setQuery(''); setRes(null); setOpen(false); }
  function clear() {
    onClear(); setQuery(''); setRes(null); setOpen(false);
    setTimeout(() => inputRef.current?.focus(), 50);
  }

  function onKeyDown(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) { setOpen(true); return; }
      const n = options.length;
      if (!n) return;
      setActive(i => e.key === 'ArrowDown' ? (i + 1) % n : (i - 1 + n) % n);
    } else if (e.key === 'Enter') {
      if (open && options[active]) { e.preventDefault(); pick(options[active]); }
      else if (!open) { e.preventDefault(); setOpen(true); }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    }
  }

  return (
    <div ref={boxRef} style={{ position: 'relative', flex: 1, maxWidth: 500 }}>
      <div
        onClick={() => setOpen(o => !o)}
        style={{
          display: 'flex', alignItems: 'center', cursor: 'pointer',
          border: `1.5px solid ${open ? C.primary : C.border}`,
          borderRadius: 10, background: '#fff', overflow: 'hidden', transition: 'border-color .15s',
        }}
      >
        {selected && !open ? (
          <>
            <div style={{ flex: 1, padding: '9px 14px' }}>
              <span style={{ fontSize: 14, fontWeight: 700, color: '#111827' }}>{selected.name}</span>
              {selected.city && <span style={{ fontSize: 11, color: '#9ca3af', marginLeft: 8 }}>{selected.city}</span>}
            </div>
            <button
              onClick={e => { e.stopPropagation(); clear(); }}
              style={{
                padding: '9px 10px', border: 'none', background: 'transparent',
                color: '#9ca3af', cursor: 'pointer', fontSize: 18, fontWeight: 700,
              }}
              title="Clear"
              aria-label="Clear selected customer"
            >×</button>
          </>
        ) : (
          <>
            <Search size={15} aria-hidden="true" style={{ margin: '0 8px 0 12px', color: '#9ca3af', flexShrink: 0 }} />
            <input
              ref={inputRef}
              value={query}
              onChange={e => { setQuery(e.target.value); setOpen(true); }}
              onKeyDown={onKeyDown}
              onClick={e => e.stopPropagation()}
              onFocus={() => setOpen(true)}
              placeholder={selected ? selected.name : 'Select a customer — or type to search'}
              aria-label="Customer"
              role="combobox"
              aria-expanded={open}
              aria-controls="customer360-options"
              style={{
                flex: 1, padding: '10px 4px', border: 'none', outline: 'none',
                fontSize: 13, background: 'transparent', cursor: 'text',
              }}
            />
            {busy && <span style={{ padding: '0 6px', color: '#9ca3af', fontSize: 12 }}>…</span>}
          </>
        )}
        <span style={{
          padding: '0 12px', color: '#9ca3af', fontSize: 11, userSelect: 'none',
          transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s',
        }}>▼</span>
      </div>

      {open && (
        <div style={{
          position: 'absolute', top: 'calc(100% + 6px)', left: 0, right: 0,
          background: '#fff', border: `1px solid ${C.border}`, borderRadius: 10,
          boxShadow: '0 8px 24px rgba(0,0,0,.1)', zIndex: 300, overflow: 'hidden',
        }}>
          <div id="customer360-options" ref={listRef} role="listbox" style={{ maxHeight: 320, overflowY: 'auto' }}>
            {options.map((p, i) => {
              const isSel = selected && String(selected.id) === String(p.id);
              // Most rows carry no city/GSTIN; an em-dash placeholder just made
              // every row twice as tall for nothing.
              const sub = [p.city, p.state, p.gstin].filter(Boolean).join(' · ');
              return (
                <div
                  key={p.id}
                  role="option"
                  aria-selected={!!isSel}
                  onMouseDown={e => { e.preventDefault(); pick(p); }}
                  onMouseEnter={() => setActive(i)}
                  style={{
                    padding: '10px 14px', cursor: 'pointer', borderBottom: '1px solid #f8f8fc',
                    background: i === active ? C.light : '#fff',
                    borderLeft: isSel ? `3px solid ${C.primary}` : '3px solid transparent',
                  }}
                >
                  <div style={{ fontSize: 13, fontWeight: 600, color: '#111827' }}>{p.name}</div>
                  {sub && <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 2 }}>{sub}</div>}
                </div>
              );
            })}
            {!options.length && (
              <div style={{ padding: '18px 14px', fontSize: 13, color: '#9ca3af', textAlign: 'center' }}>
                {loadErr || (busy ? 'Loading customers…'
                  : q ? `No customer matches "${query.trim()}"` : 'No customers yet')}
              </div>
            )}
          </div>
          {!q && all.length >= 200 && (
            <div style={{
              padding: '7px 14px', fontSize: 11, color: '#9ca3af',
              borderTop: `1px solid ${C.border}`, background: '#fcfcfe',
            }}>
              Showing the first 200 — type to search the rest by name or GSTIN.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Health Score Gauge ─────────────────────────────────────────────────────────
function HealthGauge({ score, label, grade }) {
  const color = score >= 90 ? C.green : score >= 75 ? '#16a34a' : score >= 60 ? C.amber : C.red;
  const labelColor = score >= 90 ? C.green : score >= 75 ? '#16a34a' : score >= 60 ? C.amber : C.red;
  const pct = Math.min(100, Math.max(0, score));
  return (
    <div style={{ textAlign: 'center', padding: '12px 0' }}>
      <svg width="120" height="70" viewBox="0 0 120 70">
        <path d="M10,65 A50,50,0,0,1,110,65" fill="none" stroke="#f0f0f4" strokeWidth="12" strokeLinecap="round" />
        <path
          d="M10,65 A50,50,0,0,1,110,65"
          fill="none" stroke={color} strokeWidth="12" strokeLinecap="round"
          strokeDasharray={`${(pct / 100) * 157} 157`}
        />
        <text x="60" y="58" textAnchor="middle" fontSize="20" fontWeight="800" fill={color}>{score}</text>
      </svg>
      <div style={{ fontSize: 13, fontWeight: 700, color: labelColor, marginTop: -4 }}>{label}</div>
      <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 2 }}>Grade {grade}</div>
    </div>
  );
}

// ── Sales Funnel Visual ────────────────────────────────────────────────────────
function SalesFunnel({ summary }) {
  const stages = [
    { label: 'Leads',        value: summary.lead_count,        color: '#6b7280' },
    { label: 'Opportunities',value: summary.opportunity_count, color: '#2563eb' },
    { label: 'Quotations',   value: summary.quotation_count,   color: '#6d28d9' },
    { label: 'POs Received', value: summary.po_count,          color: '#16a34a' },
  ];
  const max = Math.max(...stages.map(s => s.value), 1);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '16px 20px' }}>
      {stages.map((s) => (
        <div key={s.label} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 11, fontWeight: 600, color: '#6b7280', width: 100, textAlign: 'right' }}>{s.label}</span>
          <div style={{
            height: 26, borderRadius: 6, background: s.color,
            width: `${Math.max(6, (s.value / max) * 60)}%`,
            display: 'flex', alignItems: 'center', paddingLeft: 8,
            transition: 'width .4s',
          }}>
            <span style={{ color: '#fff', fontWeight: 700, fontSize: 12 }}>{s.value}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

// ── Project Progress Bar ───────────────────────────────────────────────────────
function MilestoneBar({ milestones }) {
  const STAGES = ['Engineering', 'Procurement', 'Manufacturing', 'FAT', 'Dispatch', 'Installation', 'Commissioning', 'SAT'];
  if (!milestones || !milestones.length) {
    return (
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 }}>
        {STAGES.map(s => (
          <span key={s} style={{
            padding: '2px 7px', borderRadius: 4, fontSize: 10, fontWeight: 600,
            background: '#f3f4f6', color: '#9ca3af',
          }}>{s}</span>
        ))}
      </div>
    );
  }
  return (
    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 }}>
      {milestones.map(m => {
        const done = m.status === 'completed';
        return (
          <span key={m.id} style={{
            padding: '2px 7px', borderRadius: 4, fontSize: 10, fontWeight: 600,
            background: done ? '#dcfce7' : '#f3f4f6',
            color: done ? '#16a34a' : '#6b7280',
          }}>
            {done ? '✓ ' : ''}{m.milestone_name}
          </span>
        );
      })}
    </div>
  );
}

// ── Tab navigation ─────────────────────────────────────────────────────────────
// Eighteen sections in one horizontal strip meant scrolling sideways to find
// "AMC". They are grouped by where the customer is in the lifecycle — the same
// order the business works in: who they are → selling → delivering → after-sales
// → money and records.
const NAV_GROUPS = [
  { title: 'Customer', items: [
    { id: 'overview',      label: 'Overview',          icon: LayoutDashboard },
    { id: 'contacts',      label: 'Contacts',          icon: Users },
    { id: 'timeline',      label: 'Timeline',          icon: History },
    { id: 'team',          label: 'Account team',      icon: Users },   // + parent / child group (from Account Detail, 8 Dec 26)
  ]},
  { title: 'Sales', items: [
    { id: 'pipeline',      label: 'Sales Pipeline',    icon: TrendingUp },
    { id: 'tenders',       label: 'Tenders',           icon: Gavel },
    { id: 'commercial',    label: 'Quotes & POs',      icon: FileText },
    { id: 'products',      label: 'Products Bought',   icon: Package },
  ]},
  { title: 'Delivery', items: [
    { id: 'projects',      label: 'Projects',          icon: Building2 },
    { id: 'engineering',   label: 'Engineering',       icon: Settings2 },
    { id: 'procurement',   label: 'Procurement & Mfg', icon: Factory },
    { id: 'quality',       label: 'Quality',           icon: ShieldCheck },
    { id: 'commissioning', label: 'Commissioning',     icon: Rocket },
  ]},
  { title: 'After-sales', items: [
    { id: 'service',       label: 'Service',           icon: LifeBuoy },
    { id: 'amc',           label: 'AMC',               icon: RefreshCw },
  ]},
  { title: 'Money & records', items: [
    { id: 'finance',       label: 'Finance',           icon: IndianRupee },
    { id: 'travel',        label: 'Travel Cost',       icon: Plane },
    { id: 'documents',     label: 'Documents',         icon: FolderOpen },
    { id: 'ceo',           label: 'Order trace',       icon: Target },
  ]},
];
const TABS = NAV_GROUPS.flatMap(g => g.items.map(i => ({ ...i, group: g.title })));
const TAB_IDS = new Set(TABS.map(t => t.id));

function SectionNav({ active, onChange, counts }) {
  const navRef = useRef(null);
  // Narrow screens turn the nav into a sideways strip; a deep link to ?tab=amc
  // would leave the selected item scrolled out of sight. Scroll only the strip
  // (never scrollIntoView — that would also move the page).
  useEffect(() => {
    const nav = navRef.current;
    if (!nav || nav.scrollWidth <= nav.clientWidth) return;
    const el = nav.querySelector(`[data-tab="${active}"]`);
    if (el) nav.scrollLeft = el.offsetLeft - nav.clientWidth / 2 + el.offsetWidth / 2;
  }, [active]);
  // Arrow keys move between sections, like any tab list.
  function onKeyDown(e) {
    if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    // From the focused item, not `active`: two quick presses land before the
    // URL update re-renders, and `active` would still be the old section.
    const cur = e.target.closest?.('[data-tab]')?.dataset.tab || active;
    const i = TABS.findIndex(t => t.id === cur);
    let n = i;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') n = (i + 1) % TABS.length;
    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') n = (i - 1 + TABS.length) % TABS.length;
    if (e.key === 'Home') n = 0;
    if (e.key === 'End') n = TABS.length - 1;
    onChange(TABS[n].id);
    e.currentTarget.querySelector(`[data-tab="${TABS[n].id}"]`)?.focus();
  }
  return (
    <nav className="c360-nav" aria-label="Customer sections" ref={navRef}>
      <div role="tablist" aria-orientation="vertical" onKeyDown={onKeyDown}>
        {NAV_GROUPS.map(g => (
          <div key={g.title} className="c360-nav-group" role="presentation">
            <div className="c360-nav-title" aria-hidden="true">{g.title}</div>
            {g.items.map(({ id, label, icon: Icon }) => {
              const sel = active === id;
              const n = counts[id];
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  data-tab={id}
                  aria-selected={sel}
                  tabIndex={sel ? 0 : -1}
                  className="c360-nav-item"
                  onClick={() => onChange(id)}
                >
                  <Icon size={15} aria-hidden="true" />{label}
                  {n > 0 && <span className="c360-nav-count">{n}</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </nav>
  );
}

// ── Timeline event renderer ────────────────────────────────────────────────────
const EVENT_COLOR = {
  email:          '#6B3FDB',
  invoice:        '#16a34a',
  ticket:         '#dc2626',
  order:          '#2563eb',
  quotation:      '#6d28d9',
  project:        '#0891b2',
  commissioning:  '#059669',
  amc:            '#6366f1',
};

function TimelineView({ events }) {
  const [shown, setShown] = useState(25);
  if (!events || !events.length) return <EmptyState icon="📅" msg="No timeline events yet" />;
  return (
    <div style={{ position: 'relative', paddingLeft: 44 }}>
      <div style={{ position: 'absolute', left: 20, top: 0, bottom: 0, width: 2, background: C.border }} />
      {events.slice(0, shown).map((ev, i) => (
        <div key={i} style={{ position: 'relative', marginBottom: 14 }}>
          <div style={{
            position: 'absolute', left: -32, top: 8, width: 24, height: 24,
            borderRadius: '50%', background: EVENT_COLOR[ev.type] || '#6b7280',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 11, zIndex: 1, border: '2px solid #fff', boxShadow: '0 1px 4px rgba(0,0,0,.1)',
          }}>
            {ev.icon}
          </div>
          <Card style={{ padding: '10px 14px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: '#111827' }}>{ev.title}</span>
                {ev.amount > 0 && (
                  <span style={{ fontSize: 12, fontWeight: 700, color: C.primary }}>{fmtINR(ev.amount)}</span>
                )}
                {ev.status && <Badge status={ev.status} />}
              </div>
              <span style={{ fontSize: 11, color: '#9ca3af', flexShrink: 0 }}>{fmtDate(ev.date)}</span>
            </div>
          </Card>
        </div>
      ))}
      {shown < events.length && (
        <button onClick={() => setShown(s => Math.min(s + 20, events.length))} style={{
          padding: '8px 20px', border: `1px solid ${C.border}`, borderRadius: 8,
          background: C.light, color: C.primary, fontWeight: 600, cursor: 'pointer', fontSize: 13,
        }}>
          Load More ({events.length - shown} remaining)
        </button>
      )}
    </div>
  );
}

// ── Google Drive Folder Structure (legacy static view) ────────────────────────
function DriveStructure({ folders, root }) {
  return (
    <div>
      <div style={{
        padding: '14px 18px', background: C.light,
        borderRadius: 10, marginBottom: 16, display: 'flex', alignItems: 'center', gap: 10,
      }}>
        <span style={{ fontSize: 22 }}>📁</span>
        <div>
          <div style={{ fontWeight: 700, fontSize: 14, color: '#111827' }}>Google Drive Root</div>
          <div style={{ fontSize: 12, color: '#6b7280', fontFamily: 'monospace' }}>{root}</div>
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 10 }}>
        {folders.map(f => (
          <div key={f.id} style={{
            ...C.card, padding: '14px 16px',
            display: 'flex', alignItems: 'flex-start', gap: 10,
            cursor: 'pointer', transition: 'box-shadow .15s',
          }}
            onMouseEnter={e => e.currentTarget.style.boxShadow = '0 4px 12px rgba(107,63,219,.12)'}
            onMouseLeave={e => e.currentTarget.style.boxShadow = 'none'}
          >
            <span style={{ fontSize: 22, flexShrink: 0 }}>📂</span>
            <div>
              <div style={{ fontSize: 12, fontWeight: 700, color: '#111827' }}>{f.name}</div>
              <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 3 }}>{f.description}</div>
            </div>
          </div>
        ))}
      </div>
      <div style={{ marginTop: 20, padding: 16, background: '#f5f3ff', borderRadius: 10, border: '1px solid #ddd6fe' }}>
        <div style={{ fontWeight: 700, fontSize: 13, color: '#5b21b6', marginBottom: 8 }}>Auto-Upload Rules</div>
        {[
          '📧 Every document emailed to customer → auto-uploaded to customer folder',
          '✍ Every signed document → stored in Google Drive',
          '🔬 FAT/SAT Reports → stored in respective customer subfolder',
          '📦 Dispatch proofs → stored in customer folder',
        ].map(rule => (
          <div key={rule} style={{ fontSize: 12, color: '#4c1d95', padding: '3px 0' }}>{rule}</div>
        ))}
      </div>
    </div>
  );
}

// ── Documents Tab — real Drive integration ─────────────────────────────────────
function DocumentsTab({ partyId, driveFolders, driveFiles, legacyDrive, driveProvisioning, onProvision, onOpenFolder }) {
  const [activeDocType, setActiveDocType] = useState(null);

  const fmtBytes = bytes => {
    if (!bytes) return '—';
    if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${bytes} B`;
  };

  // Use real Drive folder data when available
  const folders = driveFolders?.folders;
  const files   = driveFiles?.files || [];
  const counts  = driveFiles?.counts || {};

  const filteredFiles = activeDocType
    ? files.filter(f => f.doc_type === activeDocType)
    : files;

  const recentFiles = [...files].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 5);

  // Not provisioned yet
  if (folders && !driveFolders?.provisioned) {
    return (
      <div>
        {/* Show legacy static view as fallback */}
        {legacyDrive && <DriveStructure folders={legacyDrive.folders} root={legacyDrive.root} />}
        <div style={{ marginTop: 20, padding: 24, background: '#f5f3ff', borderRadius: 12, border: '1px solid #e9e4ff', textAlign: 'center' }}>
          <div style={{ fontSize: 36, marginBottom: 12 }}>📁</div>
          <div style={{ fontSize: 14, fontWeight: 700, color: '#111827', marginBottom: 6 }}>Google Drive Not Yet Provisioned</div>
          <div style={{ fontSize: 13, color: '#6b7280', marginBottom: 16 }}>
            Click below to create 14 standard subfolders for this customer in Google Drive.
          </div>
          <button
            onClick={onProvision}
            disabled={driveProvisioning}
            style={{
              padding: '10px 24px', background: '#6B3FDB', color: '#fff',
              border: 'none', borderRadius: 8, fontWeight: 700, cursor: driveProvisioning ? 'not-allowed' : 'pointer',
              fontSize: 13, opacity: driveProvisioning ? 0.6 : 1,
            }}
          >
            {driveProvisioning ? 'Creating Folders…' : 'Provision Google Drive Folders'}
          </button>
        </div>
      </div>
    );
  }

  // Drive provisioned — show full folder grid with live links
  if (folders && driveFolders?.provisioned) {
    return (
      <div>
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 20, flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 24 }}>📁</span>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14, color: '#111827' }}>Google Drive</div>
              <div style={{ fontSize: 12, color: '#6b7280', fontFamily: 'monospace' }}>{driveFolders.drive_root}</div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <span style={{
              padding: '4px 12px', background: '#dcfce7', color: '#16a34a',
              borderRadius: 20, fontSize: 11, fontWeight: 700,
            }}>✓ Drive Provisioned</span>
            {files.length > 0 && (
              <span style={{
                padding: '4px 12px', background: '#ede9fe', color: '#6B3FDB',
                borderRadius: 20, fontSize: 11, fontWeight: 700,
              }}>{files.length} files uploaded</span>
            )}
          </div>
        </div>

        {/* Recent files */}
        {recentFiles.length > 0 && (
          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="Recent Documents" count={recentFiles.length} />
            <Table
              headers={['File Name', 'Type', 'Size', 'Uploaded', 'Link']}
              emptyMsg="No recent documents"
              rows={recentFiles.map(f => (
                <tr key={f.id}>
                  <TD bold>{f.file_name}</TD>
                  <TD>{f.doc_type}</TD>
                  <TD>{fmtBytes(f.file_size_bytes)}</TD>
                  <TD>{fmtDate(f.created_at)}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}>
                    {f.drive_link
                      ? <a href={f.drive_link} target="_blank" rel="noopener noreferrer"
                          style={{ color: C.primary, fontWeight: 600, fontSize: 12 }}>Open ↗</a>
                      : <span style={{ color: '#9ca3af' }}>—</span>}
                  </td>
                </tr>
              ))}
            />
          </Card>
        )}

        {/* Folder filter chips */}
        {files.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 16 }}>
            <button
              onClick={() => setActiveDocType(null)}
              style={{
                padding: '4px 12px', borderRadius: 20, fontSize: 11, fontWeight: 600,
                border: `1px solid ${!activeDocType ? C.primary : C.border}`,
                background: !activeDocType ? C.light : '#fff',
                color: !activeDocType ? C.primary : '#6b7280',
                cursor: 'pointer',
              }}
            >All ({files.length})</button>
            {folders.filter(f => counts[f.doc_type]?.count > 0).map(f => (
              <button key={f.label} onClick={() => setActiveDocType(activeDocType === f.doc_type ? null : f.doc_type)} style={{
                padding: '4px 12px', borderRadius: 20, fontSize: 11, fontWeight: 600,
                border: `1px solid ${activeDocType === f.doc_type ? C.primary : C.border}`,
                background: activeDocType === f.doc_type ? C.light : '#fff',
                color: activeDocType === f.doc_type ? C.primary : '#6b7280',
                cursor: 'pointer',
              }}>
                {f.key} ({counts[f.doc_type]?.count || 0})
              </button>
            ))}
          </div>
        )}

        {/* Filtered file list */}
        {filteredFiles.length > 0 && (
          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title={activeDocType ? `Files: ${activeDocType}` : 'All Files'} count={filteredFiles.length} />
            <Table
              headers={['File Name', 'Folder', 'Size', 'Uploaded', 'Link']}
              emptyMsg="No files in this folder"
              rows={filteredFiles.map(f => (
                <tr key={f.id}>
                  <TD bold>{f.file_name}</TD>
                  <TD>{f.doc_type}</TD>
                  <TD>{fmtBytes(f.file_size_bytes)}</TD>
                  <TD>{fmtDate(f.created_at)}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}>
                    {f.drive_link
                      ? <a href={f.drive_link} target="_blank" rel="noopener noreferrer"
                          style={{ color: C.primary, fontWeight: 600, fontSize: 12 }}>Open ↗</a>
                      : <span style={{ color: '#9ca3af' }}>—</span>}
                  </td>
                </tr>
              ))}
            />
          </Card>
        )}

        {/* Folder grid with links */}
        <div style={{ marginBottom: 8 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: '#111827', marginBottom: 12 }}>Folder Structure</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 10 }}>
            {folders.map(f => {
              const docCounts = counts[f.doc_type] || {};
              return (
                <div key={f.label}
                  onClick={() => f.folder_url && window.open(f.folder_url, '_blank', 'noopener,noreferrer')}
                  style={{
                    ...C.card, padding: '14px 16px',
                    display: 'flex', alignItems: 'flex-start', gap: 10,
                    cursor: f.folder_url ? 'pointer' : 'default',
                    transition: 'box-shadow .15s',
                    opacity: f.provisioned ? 1 : 0.6,
                  }}
                  onMouseEnter={e => { if (f.folder_url) e.currentTarget.style.boxShadow = '0 4px 12px rgba(107,63,219,.12)'; }}
                  onMouseLeave={e => e.currentTarget.style.boxShadow = 'none'}
                >
                  <span style={{ fontSize: 22, flexShrink: 0 }}>{f.provisioned ? '📂' : '📁'}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: '#111827' }}>{f.label}</div>
                    <div style={{ display: 'flex', gap: 8, marginTop: 4, alignItems: 'center' }}>
                      {docCounts.count > 0 && (
                        <span style={{ fontSize: 11, color: C.primary, fontWeight: 600 }}>{docCounts.count} file{docCounts.count !== 1 ? 's' : ''}</span>
                      )}
                      {docCounts.last_uploaded && (
                        <span style={{ fontSize: 10, color: '#9ca3af' }}>Last: {fmtDate(docCounts.last_uploaded)}</span>
                      )}
                      {!f.provisioned && <span style={{ fontSize: 10, color: '#6d28d9' }}>Not provisioned</span>}
                    </div>
                    {f.folder_url && (
                      <div style={{ fontSize: 10, color: C.primary, marginTop: 4, fontWeight: 600 }}>Open in Drive ↗</div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Auto-routing rules */}
        <div style={{ marginTop: 20, padding: 16, background: '#f5f3ff', borderRadius: 10, border: '1px solid #ddd6fe' }}>
          <div style={{ fontWeight: 700, fontSize: 13, color: '#5b21b6', marginBottom: 8 }}>Auto-Document Routing</div>
          {[
            ['📋 Quotation PDF', '→ 02 Quotations'],
            ['📦 Purchase Order', '→ 03 Purchase Orders'],
            ['🔬 FAT Report',    '→ 07 FAT Reports'],
            ['🏗 SAT Report',    '→ 08 SAT Reports'],
            ['⚙ Commissioning', '→ 09 Commissioning Reports'],
            ['🔧 Service Report','→ 10 Service Reports'],
            ['🔄 AMC Contract',  '→ 11 AMC'],
            ['🧾 Invoice PDF',   '→ 12 Invoices'],
          ].map(([doc, folder]) => (
            <div key={doc} style={{ display: 'flex', gap: 12, fontSize: 12, color: '#4c1d95', padding: '3px 0' }}>
              <span style={{ width: 160 }}>{doc}</span>
              <span style={{ fontWeight: 600 }}>{folder}</span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // Fallback: no Drive data yet — show legacy static structure
  return legacyDrive
    ? <DriveStructure folders={legacyDrive.folders} root={legacyDrive.root} />
    : <EmptyState icon="📁" msg="Loading document structure…" />;
}

// ── Order trace (was "CEO Trace Test", renamed 8 Dec 26) ──────────────────────────────────────────────────────
function OrderTrace({ core, pipeline, projects, manufacturing, service, amc, finance, onOpenJourney }) {
  const checks = [
    {
      q: 'Who sold this customer?',
      // Account manager first; else the deal owner. The old `a || b ? x : null`
      // showed the deal owner even when an account manager was set (8 Dec 26).
      ans: core?.account?.account_manager_name
        ? `${core.account.account_manager_name} (account manager)`
        : (pipeline?.opportunities?.[0]?.assigned_to_name ? `${pipeline.opportunities[0].assigned_to_name} (deal owner)` : null),
      pass: !!(core?.account?.account_manager_name || pipeline?.opportunities?.[0]?.assigned_to_name),
    },
    {
      q: 'Which quotation was accepted?',
      ans: pipeline?.quotations?.find(q => q.status === 'accepted')?.quotation_number || null,
      pass: !!(pipeline?.quotations?.some(q => q.status === 'accepted')),
    },
    {
      q: 'Which PO was received?',
      ans: pipeline?.sales_orders?.length > 0
        ? pipeline.sales_orders.map(o => o.order_number).join(', ')
        : null,
      pass: !!(pipeline?.sales_orders?.length > 0),
    },
    {
      q: 'Which project was executed?',
      ans: projects?.projects?.length > 0
        ? projects.projects.map(p => p.project_code).join(', ')
        : null,
      pass: !!(projects?.projects?.length > 0),
    },
    {
      q: 'Which BOM revision was used?',
      ans: manufacturing?.boms?.length > 0
        ? manufacturing.boms.map(b => `${b.bom_code} Rev ${b.revision || 'A'}`).join(', ')
        : null,
      pass: !!(manufacturing?.boms?.length > 0),
    },
    {
      q: 'Which serial numbers were delivered?',
      ans: manufacturing?.production_orders?.length > 0
        ? `${manufacturing.production_orders.length} production order(s) tracked`
        : null,
      pass: !!(manufacturing?.production_orders?.length > 0),
    },
    {
      q: 'Which FAT report belongs to them?',
      ans: manufacturing?.fat_records?.length > 0
        ? manufacturing.fat_records.map(f => f.report_number || `FAT-${f.id?.slice(0,8)}`).join(', ')
        : null,
      pass: !!(manufacturing?.fat_records?.length > 0),
    },
    {
      q: 'Which SAT report belongs to them?',
      ans: manufacturing?.commissioning?.sat_reports?.length > 0
        ? `${manufacturing?.commissioning?.sat_reports?.length} SAT report(s)`
        : null,
      pass: !!(manufacturing?.commissioning?.sat_reports?.length > 0),
    },
    {
      q: 'Which service tickets exist?',
      ans: service?.tickets?.length > 0
        ? `${service.tickets.length} ticket(s) — ${service.summary?.open_tickets || 0} open`
        : null,
      pass: !!(service?.tickets?.length >= 0), // 0 is also valid (no tickets = good)
    },
    {
      q: 'Which AMC is active?',
      ans: amc?.amc_contracts?.find(a => a.status === 'active')?.contract_number || null,
      pass: !!(amc?.amc_contracts?.some(a => a.status === 'active')),
    },
    {
      q: 'How much revenue generated?',
      ans: finance ? fmtINR(finance.total_revenue) : null,
      pass: finance != null,
    },
    {
      q: 'How much profit generated?',
      ans: projects?.summary
        ? `Budget: ${fmtINR(projects.summary.total_budget)} | Actual: ${fmtINR(projects.summary.total_actual_cost)} | Margin: ${projects.summary.margin}%`
        : null,
      pass: !!(projects?.summary?.total_budget > 0),
    },
    {
      q: 'What is pending today?',
      ans: [
        service?.summary?.open_tickets ? `${service.summary.open_tickets} open tickets` : null,
        finance?.outstanding_balance > 0 ? `${fmtINR(finance.outstanding_balance)} outstanding` : null,
        projects?.projects?.filter(p => p.status === 'active').length
          ? `${projects.projects.filter(p => p.status === 'active').length} active project(s)` : null,
        amc?.summary?.expiring_soon ? `${amc.summary.expiring_soon} AMC expiring in 90d` : null,
      ].filter(Boolean).join(' | ') || 'Nothing critical pending',
      pass: true,
    },
  ];

  const passed = checks.filter(c => c.pass).length;
  const total  = checks.length;
  const pct    = Math.round((passed / total) * 100);
  const allPass = passed === total;

  return (
    <div>
      <div style={{
        ...C.card, padding: '20px 24px', marginBottom: 20,
        background: allPass ? '#f0fdf4' : pct >= 70 ? '#f5f3ff' : '#fef2f2',
        border: `1px solid ${allPass ? '#bbf7d0' : pct >= 70 ? '#ddd6fe' : '#fecaca'}`,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 800, color: '#111827' }}>Order trace — can every question be answered here?</div>
            <div style={{ fontSize: 13, color: '#6b7280', marginTop: 4 }}>
              {allPass
                ? 'Every question is answered from this customer’s records.'
                : `${total - passed} question(s) have no data yet — review below.`}
              {onOpenJourney && <> <button type="button" className="mk-link" onClick={onOpenJourney}>Follow one order end to end in Order Journey →</button></>}
            </div>
          </div>
          <div style={{ textAlign: 'center' }}>
            <div style={{ fontSize: 32, fontWeight: 800, color: allPass ? C.green : pct >= 70 ? C.amber : C.red }}>
              {pct}%
            </div>
            <div style={{ fontSize: 12, color: '#6b7280' }}>{passed}/{total} passed</div>
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {checks.map((c, i) => (
          <Card key={i} style={{ padding: '14px 18px' }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14 }}>
              <span style={{ fontSize: 18, flexShrink: 0 }}>{c.pass ? '✅' : '❌'}</span>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: '#111827', marginBottom: 4 }}>{c.q}</div>
                {c.ans
                  ? <div style={{ fontSize: 12, color: '#374151', background: '#f8f7fd', padding: '5px 10px', borderRadius: 6 }}>{c.ans}</div>
                  : <div style={{ fontSize: 12, color: '#dc2626' }}>Not available — data missing or not yet entered</div>
                }
              </div>
              {!c.pass && (
                <span style={{
                  fontSize: 10, fontWeight: 700, padding: '3px 8px', borderRadius: 20,
                  background: '#fee2e2', color: '#dc2626', flexShrink: 0,
                }}>FAILURE</span>
              )}
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}

// ── Main Component ─────────────────────────────────────────────────────────────
export default function Customer360({ setPage } = {}) {
  const toast = useToast();
  const [urlParams, setUrlParams]     = useSearchParams();
  const [partyId, setPartyId]         = useState('');
  const [selected, setSelected]       = useState(null);
  // The open section lives in the URL (?tab=), so a link can land on a
  // customer's AMC or Finance section directly and Back/refresh keep it.
  const urlTab    = urlParams.get('tab');
  const activeTab = TAB_IDS.has(urlTab) ? urlTab : 'overview';
  const setActiveTab = useCallback(id => {
    setUrlParams(prev => {
      const next = new URLSearchParams(prev);
      if (id === 'overview') next.delete('tab'); else next.set('tab', id);
      return next;
    }, { replace: true });
  }, [setUrlParams]);

  // Section data
  const [core, setCore]               = useState(null);
  const [pipeline, setPipeline]       = useState(null);
  const [projects, setProjects]       = useState(null);
  const [service, setService]         = useState(null);
  const [amc, setAmc]                 = useState(null);
  const [subscriptions, setSubscriptions] = useState(null);
  const [manufacturing, setMfg]       = useState(null);
  const [commissioning, setComm]      = useState(null);
  const [health, setHealth]           = useState(null);
  const [timeline, setTimeline]       = useState(null);
  const [drive, setDrive]             = useState(null);

  const [tenders, setTenders]         = useState(null);
  const [travel, setTravel]           = useState(null);
  const [products, setProducts]       = useState(null);
  const [productsErr, setProductsErr] = useState('');
  const [driveFolders, setDriveFolders] = useState(null);
  const [driveFiles, setDriveFiles]     = useState(null);
  const [driveProvisioning, setDriveProvisioning] = useState(false);

  const [loadingCore, setLoadingCore]         = useState(false);
  const [loadingSections, setLoadingSections] = useState(false);
  const [error, setError]                     = useState('');

  const abortRef = useRef(null);

  const loadAll = useCallback(async (id) => {
    if (!id) return;
    if (abortRef.current) abortRef.current.abort();
    abortRef.current = new AbortController();

    setLoadingCore(true);
    setError('');
    setCore(null); setPipeline(null); setProjects(null);
    setService(null); setAmc(null); setSubscriptions(null); setMfg(null); setComm(null);
    setHealth(null); setTimeline(null); setDrive(null);
    setTenders(null); setTravel(null);
    setDriveFolders(null); setDriveFiles(null);
    setProducts(null); setProductsErr('');

    // Wave 1: core data
    try {
      const r = await api.get(`/crm/customer360/${id}`);
      setCore(r.data);
    } catch (e) {
      if (e.name !== 'CanceledError') setError(e?.response?.data?.error || 'Failed to load customer');
      setLoadingCore(false);
      return;
    }
    setLoadingCore(false);
    setLoadingSections(true);

    // Wave 2: section data in parallel
    const safeGet = async (url, setter) => {
      try { const r = await api.get(url); setter(r.data); } catch {}
    };

    await Promise.all([
      safeGet(`/crm/customer360/${id}/pipeline`,        setPipeline),
      safeGet(`/crm/customer360/${id}/projects`,        setProjects),
      safeGet(`/crm/customer360/${id}/service`,         setService),
      safeGet(`/crm/customer360/${id}/amc`,             setAmc),
      safeGet(`/crm/customer360/${id}/subscriptions`,   setSubscriptions),
      safeGet(`/crm/customer360/${id}/manufacturing`,   setMfg),
      safeGet(`/crm/customer360/${id}/commissioning`,   setComm),
      safeGet(`/crm/customer360/${id}/health-score`,    setHealth),
      safeGet(`/crm/customer360/${id}/timeline`,        setTimeline),
      safeGet(`/crm/customer360/${id}/drive-folders`,   setDrive),
      safeGet(`/crm/customer360/${id}/tenders`,         setTenders),
      safeGet(`/crm/customer360/${id}/travel`,          setTravel),
      safeGet(`/crm/customer-drive/${id}/folders`,      setDriveFolders),
      safeGet(`/crm/customer-drive/${id}/files`,        setDriveFiles),
    ]);
    setLoadingSections(false);
  }, []);

  function handleSelect(p) {
    setPartyId(String(p.id));
    setSelected(p);
    loadAll(String(p.id));
    // Replacing the whole query also drops ?tab=, so a new customer opens on Overview.
    setUrlParams({ party_id: String(p.id) }, { replace: true });
  }

  function handleClear() {
    setPartyId('');
    setSelected(null);
    setError('');
    setCore(null);
    setDriveFolders(null);
    setDriveFiles(null);
    setUrlParams({}, { replace: true });
  }

  // Deep link: /Customer360?party_id=<uuid>. Before this, the page always opened
  // on the search box, so "click a customer, see their 360" was impossible —
  // Accounts, Account Detail and every other list had nowhere to link to.
  const urlPartyId = urlParams.get('party_id');
  useEffect(() => {
    if (!urlPartyId || urlPartyId === partyId) return;
    setPartyId(urlPartyId);
    loadAll(urlPartyId);
  }, [urlPartyId, partyId, loadAll]);

  // The combobox shows `selected`; when we arrived by URL there was no pick to
  // record, so adopt the party the API returned.
  useEffect(() => {
    if (core?.party && (!selected || String(selected.id) !== String(core.party.id))) {
      setSelected(core.party);
    }
  }, [core, selected]);

  // Line-level products bought. Loaded on tab open rather than in loadAll's
  // wave 2 for two reasons: it is the one section that grows with order history,
  // and wave 2's safeGet() swallows failures — here an empty table would be read
  // as "this customer never bought anything", so the error has to be visible.
  useEffect(() => {
    if (activeTab !== 'products' || !partyId || products) return;
    let cancelled = false;
    api.get(`/crm/customer360/${partyId}/products`)
      .then(r => { if (!cancelled) setProducts(r.data); })
      .catch(e => { if (!cancelled) setProductsErr(e?.response?.data?.error || 'Could not load purchase history'); });
    return () => { cancelled = true; };
  }, [activeTab, partyId, products]);

  async function handleProvisionDrive() {
    if (!partyId) return;
    setDriveProvisioning(true);
    try {
      await api.post(`/crm/customer-drive/provision/${partyId}`);
      const r = await api.get(`/crm/customer-drive/${partyId}/folders`);
      setDriveFolders(r.data);
    } catch (err) { toast.error(err?.response?.data?.error || 'Failed to provision customer drive'); }
    setDriveProvisioning(false);
  }

  function openDriveFolder(folderUrl) {
    if (folderUrl) window.open(folderUrl, '_blank', 'noopener,noreferrer');
  }

  // ── Render tab content ───────────────────────────────────────────────────────
  function renderTab() {
    if (!core) return null;
    const { party, account, contacts, invoices, crm_emails,
            outstanding_balance, total_revenue, lifetime_value } = core;

    switch (activeTab) {

      // ── OVERVIEW ──────────────────────────────────────────────────────────────
      case 'overview': {
        const activeProjects = (projects?.projects || []).filter(p => p.status === 'active').length;
        // What needs someone today — each row opens the section that owns it.
        const attention = [
          outstanding_balance > 0 && { tone: C.red, tab: 'finance',
            text: <><strong>{fmtINR(outstanding_balance)}</strong> outstanding to collect</> },
          service?.summary?.open_tickets > 0 && { tone: '#d97706', tab: 'service',
            text: <><strong>{service.summary.open_tickets}</strong> open service ticket{service.summary.open_tickets > 1 ? 's' : ''}</> },
          amc?.summary?.expiring_soon > 0 && { tone: '#d97706', tab: 'amc',
            text: <><strong>{amc.summary.expiring_soon}</strong> AMC contract{amc.summary.expiring_soon > 1 ? 's' : ''} expiring in 90 days</> },
          activeProjects > 0 && { tone: C.blue, tab: 'projects',
            text: <><strong>{activeProjects}</strong> project{activeProjects > 1 ? 's' : ''} in execution</> },
          pipeline?.summary?.opportunity_count > 0 && { tone: C.primary, tab: 'pipeline',
            text: <><strong>{pipeline.summary.opportunity_count}</strong> opportunit{pipeline.summary.opportunity_count > 1 ? 'ies' : 'y'} · {fmtINR(pipeline.summary.total_pipeline_value)} in pipeline</> },
        ].filter(Boolean);
        const sectionsLoading = loadingSections && !pipeline && !service;
        const barColor = (s, max) => s >= max * 0.8 ? C.green : s >= max * 0.5 ? '#d97706' : C.red;
        const init = n => (n || '?').split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase();

        return (
          <div className="c360-ov">
            <div className="c360-ov-main">
              <div className="c360-ov-row">
                {/* Health */}
                <section className="c360-card" aria-labelledby="c360-h-health">
                  <div className="c360-card-head" id="c360-h-health"><HeartPulse size={15} aria-hidden="true" />Health Score</div>
                  {health ? (
                    <div className="c360-health">
                      <HealthGauge score={health.score} label={health.label} grade={health.grade} />
                      <div className="c360-health-bars">
                        {[
                          ['Payment',    health.breakdown?.payment_score,         25],
                          ['Engagement', health.breakdown?.engagement_score,      25],
                          ['Orders',     health.breakdown?.order_frequency_score, 25],
                          ['Support',    health.breakdown?.support_score,         25],
                        ].map(([label, s = 0, max]) => (
                          <div key={label} className="c360-bar-row">
                            <span>{label}</span>
                            <span className="c360-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={s}>
                              <i style={{ width: `${Math.min(100, (s / max) * 100)}%`, background: barColor(s, max) }} />
                            </span>
                            <span>{s}/{max}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : <EmptyState icon="⏳" msg={loadingSections ? 'Calculating…' : 'Health score unavailable'} />}
                </section>

                {/* Funnel */}
                <section className="c360-card" aria-labelledby="c360-h-funnel">
                  <div className="c360-card-head" id="c360-h-funnel">
                    <TrendingUp size={15} aria-hidden="true" />Sales Funnel
                    <button type="button" className="c360-link" onClick={() => setActiveTab('pipeline')}>Pipeline <ChevronRight size={13} /></button>
                  </div>
                  {pipeline ? <SalesFunnel summary={pipeline.summary} />
                    : <EmptyState icon="⏳" msg={loadingSections ? 'Loading…' : 'Pipeline unavailable'} />}
                </section>
              </div>

              {/* Needs attention */}
              <section className="c360-card" aria-labelledby="c360-h-attn">
                <div className="c360-card-head" id="c360-h-attn"><AlertTriangle size={15} aria-hidden="true" />Needs Attention</div>
                {sectionsLoading ? <EmptyState icon="⏳" msg="Checking…" />
                  : attention.length ? (
                    <ul className="c360-attn-list">
                      {attention.map((a, i) => (
                        <li key={i}>
                          <button type="button" className="c360-attn-row" onClick={() => setActiveTab(a.tab)}>
                            <span className="c360-attn-dot" style={{ background: a.tone }} aria-hidden="true" />
                            <span>{a.text}</span>
                            <ChevronRight size={15} aria-hidden="true" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="c360-allclear"><CheckCircle2 size={16} aria-hidden="true" />Nothing pending for this customer.</div>
                  )}
              </section>

              {/* Recent activity */}
              <section className="c360-card" aria-labelledby="c360-h-recent">
                <div className="c360-card-head" id="c360-h-recent">
                  <History size={15} aria-hidden="true" />Recent Activity
                  {timeline?.length > 0 && (
                    <button type="button" className="c360-link" onClick={() => setActiveTab('timeline')}>Full timeline <ChevronRight size={13} /></button>
                  )}
                </div>
                {!timeline ? <EmptyState icon="⏳" msg={loadingSections ? 'Loading…' : 'Timeline unavailable'} />
                  : !timeline.length ? <EmptyState icon="📅" msg="No activity recorded yet" />
                  : (
                    <ul className="c360-recent">
                      {timeline.slice(0, 6).map((ev, i) => (
                        <li key={i}>
                          <span className="c360-attn-dot" style={{ background: EVENT_COLOR[ev.type] || '#9ca3af' }} aria-hidden="true" />
                          <span className="c360-recent-title" title={ev.title}>{ev.title}</span>
                          {ev.amount > 0 && <strong style={{ color: C.primary }}>{fmtINR(ev.amount)}</strong>}
                          {ev.status && <Badge status={ev.status} />}
                          <time>{fmtDate(ev.date)}</time>
                        </li>
                      ))}
                    </ul>
                  )}
              </section>
            </div>

            <aside className="c360-ov-side" aria-label="Customer details">
              <section className="c360-card" aria-labelledby="c360-h-profile">
                <div className="c360-card-head" id="c360-h-profile"><Briefcase size={15} aria-hidden="true" />Customer Profile</div>
                <dl className="c360-profile">
                  {[
                    ['Customer type', account?.account_type ? <Badge status={account.account_type} /> : null],
                    ['Party type',    party.type],
                    ['Industry',      account?.industry],
                    ['GSTIN',         party.gstin],
                    ['PAN',           party.pan],
                    ['City / State',  [party.city, party.state].filter(Boolean).join(', ')],
                    ['Email',         party.email],
                    ['Phone',         party.phone],
                    ['Credit limit',  account?.credit_limit ? fmtINR(account.credit_limit) : null],
                    ['Account mgr',   account?.account_manager_name],
                    ['Customer since', party.created_at ? fmtDate(party.created_at) : null],
                    ['First order',    firstOrderText],
                  ].map(([label, value]) => (
                    <div key={label}><dt>{label}</dt><dd>{value || '—'}</dd></div>
                  ))}
                </dl>
              </section>

              <section className="c360-card" aria-labelledby="c360-h-contacts">
                <div className="c360-card-head" id="c360-h-contacts">
                  <Users size={15} aria-hidden="true" />Key Contacts
                  {contacts?.length > 3 && (
                    <button type="button" className="c360-link" onClick={() => setActiveTab('contacts')}>All {contacts.length} <ChevronRight size={13} /></button>
                  )}
                </div>
                {contacts?.length ? contacts.slice(0, 3).map(c => (
                  <div key={c.id} className="c360-contact">
                    <span className="c360-avatar" aria-hidden="true">{init(c.full_name)}</span>
                    <div style={{ minWidth: 0 }}>
                      <div className="c360-contact-name">{c.full_name}</div>
                      <div className="c360-contact-sub">
                        {[c.title || c.department, c.phone || c.email].filter(Boolean).join(' · ') || '—'}
                      </div>
                    </div>
                  </div>
                )) : <EmptyState icon="👥" msg="No contacts linked yet" />}
              </section>
            </aside>
          </div>
        );
      }

      // ── CONTACTS ──────────────────────────────────────────────────────────────
      case 'contacts': {
        const avatarColors = [C.primary, C.blue, C.green, C.amber, C.red, '#0891b2'];
        const init = name => (name || '?').split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase();
        const ROLE_MAP = {
          primary: { label: 'Primary', color: C.primary },
          technical: { label: 'Technical', color: C.blue },
          commercial: { label: 'Commercial', color: C.green },
          accounts: { label: 'Accounts', color: C.amber },
          service: { label: 'Service', color: '#0891b2' },
        };
        return (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 14 }}>
            {contacts && contacts.length > 0 ? contacts.map((c, i) => (
              <Card key={c.id} style={{ padding: 18 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
                  <div style={{
                    width: 44, height: 44, borderRadius: '50%',
                    background: avatarColors[i % avatarColors.length],
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    color: '#fff', fontWeight: 700, fontSize: 15, flexShrink: 0,
                  }}>{init(c.full_name)}</div>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 14, color: '#111827' }}>{c.full_name}</div>
                    <div style={{ fontSize: 11, color: C.primary, fontWeight: 600 }}>{c.title || c.department || '—'}</div>
                    {c.contact_type && (
                      <span style={{
                        fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20, marginTop: 4, display: 'inline-block',
                        background: (ROLE_MAP[c.contact_type]?.color || '#6b7280') + '22',
                        color: ROLE_MAP[c.contact_type]?.color || '#6b7280',
                      }}>{ROLE_MAP[c.contact_type]?.label || c.contact_type}</span>
                    )}
                  </div>
                </div>
                {[['✉', c.email], ['📞', c.phone]].filter(([, v]) => v).map(([ic, val]) => (
                  <div key={ic} style={{ fontSize: 12, color: '#374151', padding: '3px 0' }}>
                    <span style={{ marginRight: 6 }}>{ic}</span>{val}
                  </div>
                ))}
              </Card>
            )) : <EmptyState icon="👥" msg="No contacts linked to this customer" />}
          </div>
        );
      }

      // ── SALES PIPELINE ────────────────────────────────────────────────────────
      case 'pipeline': return pipeline ? (
        <div>
          {/* KPIs */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 12, marginBottom: 20 }}>
            <KpiCard label="Leads" value={pipeline.summary.lead_count} color="#6b7280" />
            <KpiCard label="Opportunities" value={pipeline.summary.opportunity_count} color={C.blue} />
            <KpiCard label="Pipeline Value" value={fmtINR(pipeline.summary.total_pipeline_value)} color={C.primary} />
            <KpiCard label="Quotations" value={pipeline.summary.quotation_count} color={C.amber} />
            <KpiCard label="POs Received" value={pipeline.summary.po_count} color={C.green} />
            <KpiCard label="Won Value" value={fmtINR(pipeline.summary.won_value)} color={C.green} />
            <KpiCard label="Win Rate" value={`${pipeline.summary.win_rate}%`} color={pipeline.summary.win_rate >= 50 ? C.green : C.red} />
          </div>

          {/* Funnel */}
          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="Sales Funnel — Lead → Opportunity → Quotation → PO" />
            <SalesFunnel summary={pipeline.summary} />
          </Card>

          {/* Opportunities table */}
          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="Opportunities" count={pipeline.opportunities.length} />
            <Table
              headers={['Opportunity', 'Value', 'Probability', 'Stage', 'Assigned To', 'Close Date']}
              emptyMsg="No opportunities found"
              rows={pipeline.opportunities.map(o => (
                <tr key={o.id}>
                  <TD bold>{o.opportunity_name}</TD>
                  <TD primary>{fmtINR(o.expected_value)}</TD>
                  <TD>{o.probability_percentage != null ? `${o.probability_percentage}%` : '—'}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}>
                    <Badge status={o.stage} />
                  </td>
                  <TD>{o.assigned_to_name || '—'}</TD>
                  <TD>{fmtDate(o.expected_closing_date)}</TD>
                </tr>
              ))}
            />
          </Card>

          {/* Leads table */}
          {pipeline.leads.length > 0 && (
            <Card style={{ padding: 0 }}>
              <SectionHeader title="Associated Leads" count={pipeline.leads.length} />
              <Table
                headers={['Company', 'Contact', 'Source', 'Status', 'Assigned To', 'Date']}
                emptyMsg="No leads"
                rows={pipeline.leads.map(l => (
                  <tr key={l.id}>
                    <TD bold>{l.company_name}</TD>
                    <TD>{l.contact_person}</TD>
                    <TD>{l.lead_source}</TD>
                    <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={l.status} /></td>
                    <TD>{l.assigned_to_name || '—'}</TD>
                    <TD>{fmtDate(l.created_at)}</TD>
                  </tr>
                ))}
              />
            </Card>
          )}
        </div>
      ) : <EmptyState icon="📊" msg="Loading pipeline data…" />;

      // ── COMMERCIAL ────────────────────────────────────────────────────────────
      case 'commercial': return (
        <div>
          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="All Quotations" count={pipeline?.quotations?.length || 0} />
            <Table
              headers={['Quotation No.', 'Date', 'Validity', 'Value', 'Status']}
              emptyMsg="No quotations found"
              rows={(pipeline?.quotations || []).map(q => (
                <tr key={q.id}>
                  <TD primary>{q.quotation_number}</TD>
                  <TD>{fmtDate(q.quotation_date)}</TD>
                  <TD>{fmtDate(q.validity_date)}</TD>
                  <TD bold>{fmtINR(q.total_amount)}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={q.status} /></td>
                </tr>
              ))}
            />
          </Card>

          <Card style={{ padding: 0 }}>
            <SectionHeader title="Purchase Orders Received" count={pipeline?.sales_orders?.length || 0} />
            <Table
              headers={['PO Number', 'PO Date', 'Delivery Date', 'Value', 'Status']}
              emptyMsg="No purchase orders found"
              rows={(pipeline?.sales_orders || []).map(o => (
                <tr key={o.id}>
                  <TD primary>{o.order_number}</TD>
                  <TD>{fmtDate(o.order_date)}</TD>
                  <TD>{fmtDate(o.delivery_date)}</TD>
                  <TD bold>{fmtINR(o.total_amount)}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={o.status} /></td>
                </tr>
              ))}
            />
          </Card>
        </div>
      );

      // ── PRODUCTS BOUGHT ───────────────────────────────────────────────────────
      // The Commercial tab above lists quotations and orders at header level —
      // one row, one total. This is the line detail underneath: which product,
      // on what date, at what unit price.
      case 'products': {
        if (productsErr) return <ErrorBox msg={productsErr} />;
        if (!products)   return <EmptyState icon="⏳" msg="Loading purchase lines…" />;
        const ps = products.summary || {};
        return (
          <div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 12, marginBottom: 20 }}>
              <KpiCard label="Distinct Products" value={String(ps.product_count || 0)} color={C.primary} />
              <KpiCard label="Order/Invoice Lines" value={String(ps.line_count || 0)} />
              <KpiCard label="Total Billed & Ordered" value={fmtINR(ps.total_value)} color={C.green} />
              <KpiCard label="First Purchase" value={fmtDate(ps.first_purchase)} />
              <KpiCard label="Latest Purchase" value={fmtDate(ps.last_purchase)} />
              <KpiCard label="Quoted (not bought)" value={String(ps.quote_count || 0)} color={C.blue} />
            </div>

            <Card style={{ marginBottom: 20, padding: 0 }}>
              <SectionHeader title="Products Bought" count={(products.products || []).length} />
              <Table
                headers={['Product', 'Code', 'Unit', 'Times', 'Total Qty', 'Last Price', 'Avg Realised', 'Lowest', 'Highest', 'Total Value', 'First', 'Latest']}
                emptyMsg="No products invoiced or ordered yet"
                rows={(products.products || []).map((p, i) => (
                  <tr key={p.item_id ?? `${p.product_name}-${i}`}>
                    <TD bold>{p.product_name}</TD>
                    <TD primary>{p.item_code || '—'}</TD>
                    <TD>{p.unit || '—'}</TD>
                    <TD>{p.line_count}</TD>
                    <TD>{fmtQty(p.total_qty)}</TD>
                    <TD bold>{fmtRs(p.last_price)}</TD>
                    <TD><span title="Total value divided by total quantity. It can differ from the unit prices beside it when a line amount carries a discount or was overridden.">{fmtRs(p.avg_price)}</span></TD>
                    <TD>{fmtRs(p.min_price)}</TD>
                    <TD>{fmtRs(p.max_price)}</TD>
                    <TD bold>{fmtINR(p.total_value)}</TD>
                    <TD>{fmtDate(p.first_purchased)}</TD>
                    <TD>{fmtDate(p.last_purchased)}</TD>
                  </tr>
                ))}
              />
            </Card>

            <Card style={{ marginBottom: 20, padding: 0 }}>
              <SectionHeader title="Every Order & Invoice Line" count={(products.lines || []).length} />
              <Table
                headers={['Document', 'Type', 'Date', 'Product', 'Qty', 'Unit', 'Unit Price', 'Amount', 'Status']}
                emptyMsg="No lines recorded"
                rows={(products.lines || []).map((l, i) => (
                  <tr key={`${l.doc_type}-${l.doc_id}-${i}`}>
                    <TD primary>{l.doc_number || `#${l.doc_id}`}</TD>
                    <TD>{l.doc_type}</TD>
                    <TD>{fmtDate(l.doc_date)}</TD>
                    <TD bold>{l.product_name}</TD>
                    <TD>{fmtQty(l.quantity)}</TD>
                    <TD>{l.unit || '—'}</TD>
                    <TD bold>{fmtRs(l.unit_price)}</TD>
                    <TD>{fmtRs(l.amount)}</TD>
                    <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={l.status} /></td>
                  </tr>
                ))}
              />
            </Card>

            {(products.quotes || []).length > 0 && (
              <Card style={{ padding: 0 }}>
                <SectionHeader title="Quoted — not bought" count={products.quotes.length} />
                <Table
                  headers={['Quotation', 'Date', 'Valid Till', 'Product', 'Qty', 'Unit Price', 'Amount', 'Status']}
                  emptyMsg="Nothing quoted"
                  rows={products.quotes.map((q, i) => (
                    <tr key={`${q.doc_id}-${i}`}>
                      <TD primary>{q.doc_number || `#${q.doc_id}`}</TD>
                      <TD>{fmtDate(q.doc_date)}</TD>
                      <TD>{fmtDate(q.validity_date)}</TD>
                      <TD bold>{q.product_name}</TD>
                      <TD>{fmtQty(q.quantity)}</TD>
                      <TD bold>{fmtRs(q.unit_price)}</TD>
                      <TD>{fmtRs(q.amount)}</TD>
                      <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={q.status} /></td>
                    </tr>
                  ))}
                />
              </Card>
            )}
          </div>
        );
      }

      // ── PROJECTS ──────────────────────────────────────────────────────────────
      case 'projects': return projects ? (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 12, marginBottom: 20 }}>
            <KpiCard label="Total Projects" value={projects.summary.total_projects} />
            <KpiCard label="Active" value={projects.summary.active_projects} color={C.blue} />
            <KpiCard label="Completed" value={projects.summary.completed_projects} color={C.green} />
            <KpiCard label="Total Budget" value={fmtINR(projects.summary.total_budget)} color={C.primary} />
            <KpiCard label="Actual Cost" value={fmtINR(projects.summary.total_actual_cost)} color={C.amber} />
            <KpiCard label="Margin" value={`${projects.summary.margin}%`} color={projects.summary.margin >= 20 ? C.green : C.red} />
          </div>

          {projects.projects.length === 0
            ? <EmptyState icon="🏗" msg="No projects found for this customer" />
            : projects.projects.map(p => (
              <Card key={p.id} style={{ marginBottom: 14, padding: 0 }}>
                <div style={{ padding: '14px 18px', borderBottom: '1px solid #f0f0f4' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                    <div>
                      <span style={{ fontSize: 13, fontWeight: 700, color: C.primary }}>{p.project_code}</span>
                      <span style={{ marginLeft: 10, fontSize: 14, fontWeight: 700, color: '#111827' }}>{p.project_name}</span>
                    </div>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <Badge status={p.status} />
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 20, marginTop: 10, flexWrap: 'wrap' }}>
                    {[
                      ['PM',       p.project_manager_name],
                      ['Start',    fmtDate(p.start_date)],
                      ['End',      fmtDate(p.end_date)],
                      ['Budget',   fmtINR(p.budget_amount)],
                      ['Actual',   fmtINR(p.actual_cost)],
                      ['Margin',   p.budget_amount > 0 ? `${Math.round(((p.budget_amount - p.actual_cost) / p.budget_amount) * 100)}%` : '—'],
                      ['Health',   p.health_score != null ? `${p.health_score}%` : '—'],
                      ['Milestones', `${p.milestones_done}/${p.milestone_count}`],
                    ].map(([k, v]) => (
                      <div key={k} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span style={{ fontSize: 10, color: '#9ca3af', textTransform: 'uppercase' }}>{k}</span>
                        <span style={{ fontSize: 12, fontWeight: 700, color: '#374151' }}>{v || '—'}</span>
                      </div>
                    ))}
                  </div>
                </div>
                <div style={{ padding: '10px 18px' }}>
                  <div style={{ fontSize: 11, color: '#9ca3af', marginBottom: 4 }}>MILESTONE STAGES</div>
                  <MilestoneBar milestones={p.milestones} />
                </div>
              </Card>
            ))}
        </div>
      ) : <EmptyState icon="⏳" msg="Loading projects…" />;

      // ── ENGINEERING ───────────────────────────────────────────────────────────
      case 'engineering': return (
        <div>
          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="Associated BOMs" count={manufacturing?.boms?.length || 0} />
            <Table
              headers={['BOM Code', 'Product', 'Revision', 'Status', 'Created']}
              emptyMsg="No BOMs linked to this customer's production orders"
              rows={(manufacturing?.boms || []).map(b => (
                <tr key={b.id}>
                  <TD primary>{b.bom_code}</TD>
                  <TD bold>{b.product_name}</TD>
                  <TD>{b.revision || 'A'}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={b.status} /></td>
                  <TD>{fmtDate(b.created_at)}</TD>
                </tr>
              ))}
            />
          </Card>

          <Card style={{ padding: 16 }}>
            <div style={{ fontWeight: 700, fontSize: 13, color: '#374151', marginBottom: 12 }}>
              Engineering Document Checklist
            </div>
            {[
              'BOM Revisions',
              'Engineering Change Notices (ECNs)',
              'Drawings (GA, Electrical, Piping)',
              'Technical Documents',
              'Approval History',
              'Test Procedures',
            ].map(item => (
              <div key={item} style={{
                display: 'flex', alignItems: 'center', gap: 10,
                padding: '6px 0', borderBottom: '1px solid #f8f8fc', fontSize: 12, color: '#374151',
              }}>
                <span style={{ color: '#d1d5db', fontSize: 16 }}>☐</span>
                {item}
              </div>
            ))}
          </Card>
        </div>
      );

      // ── PROCUREMENT & MANUFACTURING ───────────────────────────────────────────
      case 'procurement': return (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 12, marginBottom: 20 }}>
            <KpiCard label="Production Orders" value={manufacturing?.summary?.total_production_orders || 0} />
            <KpiCard label="FAT Records" value={manufacturing?.summary?.fat_count || 0} color={C.blue} />
            <KpiCard label="NCR Count" value={manufacturing?.summary?.ncr_count || 0} color={manufacturing?.summary?.open_ncrs > 0 ? C.red : C.green} />
            <KpiCard label="Open NCRs" value={manufacturing?.summary?.open_ncrs || 0} color={C.red} />
          </div>

          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="Production Orders" count={manufacturing?.production_orders?.length || 0} />
            <Table
              headers={['Order No.', 'BOM', 'Product', 'Status', 'Planned Start', 'Planned End', 'Qty Planned', 'Qty Produced']}
              emptyMsg="No production orders linked to this customer"
              rows={(manufacturing?.production_orders || []).map(o => (
                <tr key={o.id}>
                  <TD primary>{o.order_number || o.id?.slice(0, 8)}</TD>
                  <TD>{o.bom_code || '—'}</TD>
                  <TD bold>{o.product_name || '—'}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={o.status} /></td>
                  <TD>{fmtDate(o.planned_start)}</TD>
                  <TD>{fmtDate(o.planned_end)}</TD>
                  <TD>{o.quantity_planned}</TD>
                  <TD>{o.quantity_produced}</TD>
                </tr>
              ))}
            />
          </Card>

          <Card style={{ padding: 0 }}>
            <SectionHeader title="Non-Conformance Reports (NCRs)" count={manufacturing?.ncrs?.length || 0} />
            <Table
              headers={['NCR Number', 'Description', 'Severity', 'Status', 'Date']}
              emptyMsg="No NCRs for this customer"
              rows={(manufacturing?.ncrs || []).map(n => (
                <tr key={n.id}>
                  <TD primary>{n.ncr_number}</TD>
                  <TD>{n.description}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={n.severity} /></td>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={n.status} /></td>
                  <TD>{fmtDate(n.created_at)}</TD>
                </tr>
              ))}
            />
          </Card>
        </div>
      );

      // ── QUALITY ───────────────────────────────────────────────────────────────
      case 'quality': return (
        <div>
          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="FAT Reports (Factory Acceptance Tests)" count={manufacturing?.fat_records?.length || 0} />
            <Table
              headers={['Report No.', 'Scheduled', 'Completed', 'Witness', 'Result', 'Status']}
              emptyMsg="No FAT reports for this customer"
              rows={(manufacturing?.fat_records || []).map(f => (
                <tr key={f.id}>
                  <TD primary>{f.report_number || f.id?.slice(0, 8)}</TD>
                  <TD>{fmtDate(f.scheduled_date)}</TD>
                  <TD>{fmtDate(f.completed_date)}</TD>
                  <TD>{f.witness_name || '—'}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={f.result} /></td>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={f.status} /></td>
                </tr>
              ))}
            />
          </Card>

          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="SAT Reports (Site Acceptance Tests)" count={commissioning?.sat_reports?.length || 0} />
            <Table
              headers={['Report No.', 'SAT Date', 'Witness', 'Result', 'Status']}
              emptyMsg="No SAT reports for this customer"
              rows={(commissioning?.sat_reports || []).map(s => (
                <tr key={s.id}>
                  <TD primary>{s.report_number}</TD>
                  <TD>{fmtDate(s.sat_date)}</TD>
                  <TD>{s.witness_name || '—'}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={s.result} /></td>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={s.status} /></td>
                </tr>
              ))}
            />
          </Card>

          <Card style={{ padding: 0 }}>
            <SectionHeader title="NCRs & Quality Issues" count={manufacturing?.ncrs?.length || 0} />
            {manufacturing?.ncrs?.length === 0
              ? <EmptyState icon="✅" msg="No NCRs — clean quality record" />
              : <Table
                headers={['NCR No.', 'Issue', 'Severity', 'Status', 'Date']}
                rows={(manufacturing?.ncrs || []).map(n => (
                  <tr key={n.id}>
                    <TD primary>{n.ncr_number}</TD>
                    <TD>{n.description}</TD>
                    <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={n.severity} /></td>
                    <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={n.status} /></td>
                    <TD>{fmtDate(n.created_at)}</TD>
                  </tr>
                ))}
              />
            }
          </Card>
        </div>
      );

      // ── COMMISSIONING ─────────────────────────────────────────────────────────
      case 'commissioning': return commissioning ? (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 12, marginBottom: 20 }}>
            <KpiCard label="Commissioning Reports" value={commissioning.summary.commissioning_count} />
            <KpiCard label="SAT Reports" value={commissioning.summary.sat_count} color={C.blue} />
            <KpiCard label="Dispatches" value={commissioning.summary.dispatch_count} color={C.green} />
            <KpiCard label="Pending Commissioning" value={commissioning.summary.pending_commissioning} color={C.amber} />
            <KpiCard label="Accepted SATs" value={commissioning.summary.accepted_sat} color={C.green} />
          </div>

          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="Commissioning Reports" count={commissioning.commissioning_reports.length} />
            <Table
              headers={['Report No.', 'Site', 'Date', 'Engineer', 'Acceptance Status', 'Status']}
              emptyMsg="No commissioning reports"
              rows={commissioning.commissioning_reports.map(c => (
                <tr key={c.id}>
                  <TD primary>{c.report_number || c.id?.slice(0, 8)}</TD>
                  <TD>{c.site_location || '—'}</TD>
                  <TD>{fmtDate(c.commissioning_date)}</TD>
                  <TD>{c.engineer_id || '—'}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={c.acceptance_status} /></td>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={c.status} /></td>
                </tr>
              ))}
            />
          </Card>

          <Card style={{ padding: 0 }}>
            <SectionHeader title="Dispatch Records" count={commissioning.dispatch_records.length} />
            <Table
              headers={['Dispatch No.', 'Date', 'Mode', 'Tracking', 'Vehicle', 'Driver', 'Delivery Date', 'Status']}
              emptyMsg="No dispatch records"
              rows={commissioning.dispatch_records.map(d => (
                <tr key={d.id}>
                  <TD primary>{d.dispatch_number}</TD>
                  <TD>{fmtDate(d.dispatch_date)}</TD>
                  <TD>{d.transport_mode || '—'}</TD>
                  <TD>{d.tracking_number || '—'}</TD>
                  <TD>{d.vehicle_number || '—'}</TD>
                  <TD>{d.driver_name || '—'}</TD>
                  <TD>{fmtDate(d.delivery_date)}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={d.status} /></td>
                </tr>
              ))}
            />
          </Card>
        </div>
      ) : <EmptyState icon="⏳" msg="Loading commissioning data…" />;

      // ── SERVICE ───────────────────────────────────────────────────────────────
      case 'service': return service ? (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 12, marginBottom: 20 }}>
            <KpiCard label="Open Tickets" value={service.summary.open_tickets} color={service.summary.open_tickets > 0 ? C.red : C.green} />
            <KpiCard label="Closed Tickets" value={service.summary.closed_tickets} color={C.green} />
            <KpiCard label="Critical Open" value={service.summary.critical_open} color={service.summary.critical_open > 0 ? C.red : '#6b7280'} />
            <KpiCard label="Field Visits" value={service.summary.total_visits} color={C.blue} />
            <KpiCard label="Avg Resolution" value={fmtDays(service.summary.avg_resolution_days)} color={C.amber} />
          </div>

          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="Support Tickets" count={service.tickets.length} />
            <Table
              headers={['Subject', 'Priority', 'Status', 'Created', 'Resolved', 'Resolution Days']}
              emptyMsg="No support tickets"
              rows={service.tickets.map(t => (
                <tr key={t.id}>
                  <TD bold>{t.subject}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={t.priority} /></td>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={t.status} /></td>
                  <TD>{fmtDate(t.created_at)}</TD>
                  <TD>{fmtDate(t.resolved_at)}</TD>
                  <TD>{t.resolution_days != null ? `${t.resolution_days}d` : '—'}</TD>
                </tr>
              ))}
            />
          </Card>

          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="Service Contracts" count={service.service_contracts.length} />
            <Table
              headers={['Contract No.', 'Start', 'End', 'Coverage', 'Value', 'Status']}
              emptyMsg="No service contracts"
              rows={service.service_contracts.map(c => (
                <tr key={c.id}>
                  <TD primary>{c.contract_number}</TD>
                  <TD>{fmtDate(c.start_date)}</TD>
                  <TD>{fmtDate(c.end_date)}</TD>
                  <TD>{c.coverage_type || '—'}</TD>
                  <TD bold>{fmtINR(c.contract_value)}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={c.status} /></td>
                </tr>
              ))}
            />
          </Card>

          <Card style={{ padding: 0 }}>
            <SectionHeader title="Field Service Visits" count={service.field_visits.length} />
            <Table
              headers={['Visit Date', 'Purpose', 'Engineer', 'Status', 'Notes']}
              emptyMsg="No field service visits"
              rows={service.field_visits.map(v => (
                <tr key={v.id}>
                  <TD>{fmtDate(v.visit_date)}</TD>
                  <TD bold>{v.purpose || '—'}</TD>
                  <TD>{v.engineer_name || '—'}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={v.status} /></td>
                  <TD>{v.notes || '—'}</TD>
                </tr>
              ))}
            />
          </Card>
        </div>
      ) : <EmptyState icon="⏳" msg="Loading service data…" />;

      // ── AMC ───────────────────────────────────────────────────────────────────
      case 'amc': return amc ? (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 12, marginBottom: 20 }}>
            <KpiCard label="Total Contracts" value={amc.summary.total_contracts} />
            <KpiCard label="Active" value={amc.summary.active_contracts} color={C.green} />
            <KpiCard label="Expiring in 90d" value={amc.summary.expiring_soon} color={amc.summary.expiring_soon > 0 ? C.red : C.green} />
            <KpiCard label="AMC Revenue" value={fmtINR(amc.summary.total_amc_revenue)} color={C.primary} />
          </div>

          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="AMC Contracts" count={amc.amc_contracts.length} />
            <Table
              headers={['Contract No.', 'Coverage', 'Start', 'End', 'Renewal Date', 'Annual Value', 'Total Value', 'Status']}
              emptyMsg="No AMC contracts"
              rows={amc.amc_contracts.map(a => (
                <tr key={a.id}>
                  <TD primary>{a.contract_number}</TD>
                  <TD>{a.coverage_type || '—'}</TD>
                  <TD>{fmtDate(a.start_date)}</TD>
                  <TD>{fmtDate(a.end_date)}</TD>
                  <TD>{fmtDate(a.renewal_date)}</TD>
                  <TD bold>{fmtINR(a.annual_value)}</TD>
                  <TD>{fmtINR(a.total_value)}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={a.status} /></td>
                </tr>
              ))}
            />
          </Card>

          {amc.warranty_records.length > 0 && (
            <Card style={{ marginBottom: 20, padding: 0 }}>
              <SectionHeader title="Warranty Register" count={amc.warranty_records.length} />
              <Table
                headers={['Product', 'Serial No.', 'Type', 'Warranty Start', 'Warranty End', 'Status']}
                emptyMsg="No warranty records"
                rows={amc.warranty_records.map(w => (
                  <tr key={w.id}>
                    <TD bold>{w.product_name}</TD>
                    <TD primary>{w.serial_number}</TD>
                    <TD>{w.warranty_type || '—'}</TD>
                    <TD>{fmtDate(w.warranty_start)}</TD>
                    <TD>{fmtDate(w.warranty_end)}</TD>
                    <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={w.status} /></td>
                  </tr>
                ))}
              />
            </Card>
          )}

          {/* Subscriptions — a separate commercial product (SaaS-style recurring
              billing vs. AMC's service contracts), deliberately a different table,
              surfaced here so both renewal tracks for this customer are visible
              in one place instead of two disconnected modules. */}
          {subscriptions && (
            <Card style={{ padding: 0 }}>
              <SectionHeader
                title="Subscriptions"
                count={subscriptions.subscriptions.length}
                extra={subscriptions.summary.active > 0 ? `${subscriptions.summary.active} active · MRR ${fmtINR(subscriptions.summary.mrr)}` : undefined}
              />
              <Table
                headers={['Plan', 'Amount', 'Cycle', 'Next Billing', 'Auto-Renew', 'Status']}
                emptyMsg="No subscriptions"
                rows={subscriptions.subscriptions.map(s => (
                  <tr key={s.id}>
                    <TD bold>{s.plan_name}</TD>
                    <TD>{fmtINR(s.amount)}</TD>
                    <TD>{s.billing_cycle || '—'}</TD>
                    <TD>{fmtDate(s.next_billing_date)}</TD>
                    <TD>{s.auto_renew ? 'Yes' : 'No'}</TD>
                    <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={s.status} /></td>
                  </tr>
                ))}
              />
            </Card>
          )}
        </div>
      ) : <EmptyState icon="⏳" msg="Loading AMC data…" />;

      // ── FINANCE ───────────────────────────────────────────────────────────────
      case 'finance': {
        // Aging buckets
        const now = Date.now();
        const agingBuckets = [
          { range: 'Current',    amount: 0 },
          { range: '1–30 days',  amount: 0 },
          { range: '31–60 days', amount: 0 },
          { range: '61–90 days', amount: 0 },
          { range: '90+ days',   amount: 0 },
        ];
        (invoices || []).filter(i => i.status !== 'paid').forEach(inv => {
          const age = Math.floor((now - new Date(inv.created_at)) / 86400000);
          const amt = parseFloat(inv.total_amount || 0);
          if (age <= 0)       agingBuckets[0].amount += amt;
          else if (age <= 30) agingBuckets[1].amount += amt;
          else if (age <= 60) agingBuckets[2].amount += amt;
          else if (age <= 90) agingBuckets[3].amount += amt;
          else                agingBuckets[4].amount += amt;
        });
        const hasAging = agingBuckets.some(b => b.amount > 0);

        return (
          <div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 12, marginBottom: 20 }}>
              <KpiCard label="Total Revenue" value={fmtINR(total_revenue)} color={C.green} />
              <KpiCard label="Outstanding" value={fmtINR(outstanding_balance)} color={outstanding_balance > 0 ? C.red : C.green} />
              <KpiCard label="Lifetime Value" value={fmtINR(lifetime_value)} color={C.primary} />
              <KpiCard label="Avg Order Value" value={fmtINR(core.avg_order_value)} color={C.blue} />
              <KpiCard label="Total Invoices" value={core.total_invoices} />
              <KpiCard label="Orders This Year" value={core.orders_this_year} />
              <KpiCard label="Avg Days to Pay" value={fmtDays(core.avg_days_to_pay)} color={core.avg_days_to_pay > 45 ? C.red : C.green} />
            </div>

            <Card style={{ marginBottom: 20, padding: 0 }}>
              <SectionHeader title="Invoices" count={invoices?.length || 0} />
              <Table
                headers={['Invoice No.', 'Date', 'Due Date', 'Amount', 'Status']}
                emptyMsg="No invoices found"
                rows={(invoices || []).map(inv => (
                  <tr key={inv.id}>
                    <TD primary>{inv.invoice_number || inv.id}</TD>
                    <TD>{fmtDate(inv.created_at)}</TD>
                    <TD>{fmtDate(inv.due_date)}</TD>
                    <TD bold>{fmtINR(inv.total_amount)}</TD>
                    <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={inv.status} /></td>
                  </tr>
                ))}
              />
            </Card>

            {hasAging && (
              <Card style={{ padding: 20 }}>
                <div style={{ fontWeight: 700, fontSize: 14, color: '#111827', marginBottom: 16 }}>Aging Analysis (Outstanding)</div>
                <ResponsiveContainer width="100%" height={200}>
                  <BarChart data={agingBuckets.filter(b => b.amount > 0)} margin={{ top: 5, right: 20, left: 10, bottom: 5 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f4" />
                    <XAxis dataKey="range" tick={{ fontSize: 12 }} />
                    <YAxis tickFormatter={v => v >= 100000 ? `₹${(v / 100000).toFixed(1)}L` : `₹${(v / 1000).toFixed(0)}K`} tick={{ fontSize: 11 }} />
                    <Tooltip formatter={v => [fmtINR(v), 'Outstanding']} />
                    <Bar dataKey="amount" radius={[6, 6, 0, 0]}>
                      {agingBuckets.map((_, i) => (
                        <Cell key={i} fill={['#6B3FDB', '#a78bfa', '#8b5cf6', '#f87171', '#dc2626'][i]} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </Card>
            )}
          </div>
        );
      }

      // ── DOCUMENTS ─────────────────────────────────────────────────────────────
      case 'documents': return (
        <DocumentsTab
          partyId={partyId}
          driveFolders={driveFolders}
          driveFiles={driveFiles}
          legacyDrive={drive}
          driveProvisioning={driveProvisioning}
          onProvision={handleProvisionDrive}
          onOpenFolder={openDriveFolder}
        />
      );

      // ── TENDERS ───────────────────────────────────────────────────────────────
      case 'tenders': return tenders ? (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 12, marginBottom: 20 }}>
            <KpiCard label="Total Tenders" value={tenders.summary.total} />
            <KpiCard label="Live / Active" value={tenders.summary.live} color={C.blue} />
            <KpiCard label="Won" value={tenders.summary.won} color={C.green} />
            <KpiCard label="Lost" value={tenders.summary.lost} color={C.red} />
            <KpiCard label="Total Bid Value" value={fmtINR(tenders.summary.total_bid_value)} color={C.primary} />
            <KpiCard label="Won Value" value={fmtINR(tenders.summary.won_value)} color={C.green} />
            <KpiCard label="Strike Rate" value={`${tenders.summary.strike_rate}%`} color={tenders.summary.strike_rate >= 40 ? C.green : C.amber} />
          </div>

          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="Tender / Bid Register" count={tenders.tenders.length} />
            {tenders.tenders.length === 0
              ? <EmptyState icon="📑" msg="No tenders found for this customer" />
              : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr style={{ background: '#fafafa' }}>
                        {['Opportunity', 'Tender No.', 'Source', 'Bid Value', 'Deadline', 'Bid Type', 'EMD', 'EMD Status', 'LOA Received', 'LOA Value', 'Stage', 'Assigned To'].map(h => (
                          <th key={h} style={{ padding: '8px 14px', fontSize: 11, fontWeight: 700, color: '#6b7280', textAlign: 'left', textTransform: 'uppercase', borderBottom: '1px solid #f0f0f4', whiteSpace: 'nowrap' }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {tenders.tenders.map(t => (
                        <tr key={t.id}>
                          <TD bold>{t.opportunity_name}</TD>
                          <TD primary>{t.tender_number || '—'}</TD>
                          <TD>{t.tender_source || '—'}</TD>
                          <TD bold>{fmtINR(t.expected_value)}</TD>
                          <TD>{fmtDate(t.submission_deadline)}</TD>
                          <TD>{t.bid_type || '—'}</TD>
                          <TD>{t.emd_amount ? fmtINR(t.emd_amount) : '—'}</TD>
                          <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}>
                            {t.emd_status ? <Badge status={t.emd_status} /> : <span style={{ color: '#9ca3af' }}>—</span>}
                          </td>
                          <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}>
                            {t.loa_received
                              ? <span style={{ color: C.green, fontWeight: 700 }}>Yes {t.loa_date ? `(${fmtDate(t.loa_date)})` : ''}</span>
                              : <span style={{ color: '#9ca3af' }}>No</span>}
                          </td>
                          <TD bold>{t.loa_amount ? fmtINR(t.loa_amount) : '—'}</TD>
                          <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}>
                            <Badge status={t.stage} />
                          </td>
                          <TD>{t.assigned_to_name || '—'}</TD>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            }
          </Card>
        </div>
      ) : <EmptyState icon="⏳" msg="Loading tender data…" />;

      // ── TRAVEL COST ────────────────────────────────────────────────────────────
      case 'travel': return travel ? (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 12, marginBottom: 20 }}>
            <KpiCard label="Customer Visits" value={travel.summary.total_visits} color={C.blue} />
            <KpiCard label="Trips" value={travel.summary.total_project_trips} color={C.primary} />
            <KpiCard label="Travel Cost (actual)" value={fmtINR(travel.summary.total_travel_cost)} color={C.amber} />
            <KpiCard label="Estimated (approved trips)" value={fmtINR(travel.summary.estimated || 0)} color={C.blue} />
          </div>

          {/* By Type breakdown */}
          {travel.by_type.length > 0 && (
            <Card style={{ marginBottom: 20, padding: 16 }}>
              <div style={{ fontWeight: 700, fontSize: 14, color: '#111827', marginBottom: 14 }}>Travel Cost by Type</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {travel.by_type.map(t => {
                  const total = travel.summary.total_travel_cost || 1;
                  return (
                    <div key={t.type} style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                      <span style={{ width: 140, fontSize: 12, fontWeight: 600, color: '#374151' }}>{t.type}</span>
                      <div style={{ flex: 1, height: 22, background: '#f3f4f6', borderRadius: 6, overflow: 'hidden' }}>
                        <div style={{ height: '100%', background: C.primary, width: `${Math.min(100, (t.cost / total) * 100)}%`, borderRadius: 6, display: 'flex', alignItems: 'center', paddingLeft: 8 }}>
                          <span style={{ color: '#fff', fontSize: 11, fontWeight: 700 }}>{t.trips} trip{t.trips !== 1 ? 's' : ''}</span>
                        </div>
                      </div>
                      <span style={{ fontSize: 12, fontWeight: 700, color: C.primary, width: 90, textAlign: 'right' }}>{fmtINR(t.cost)}</span>
                    </div>
                  );
                })}
              </div>
            </Card>
          )}

          {/* Customer Visits */}
          <Card style={{ marginBottom: 20, padding: 0 }}>
            <SectionHeader title="Visit Reports" count={travel.customer_visits.length} />
            <Table
              headers={['Visit Date', 'Type', 'Purpose', 'Location', 'Visited By', 'Next Follow-up']}
              emptyMsg="No customer visits recorded"
              rows={(travel.customer_visits || []).map(v => (
                <tr key={v.id}>
                  <TD bold>{fmtDate(v.visit_date)}</TD>
                  <TD>{v.visit_type || '—'}</TD>
                  <TD>{v.purpose || '—'}</TD>
                  <TD>{v.location || '—'}</TD>
                  <TD>{v.visited_by_name || '—'}</TD>
                  <TD>{fmtDate(v.next_followup_date)}</TD>
                </tr>
              ))}
            />
          </Card>

          {/* Project Travel */}
          <Card style={{ padding: 0 }}>
            <SectionHeader title="Trips — sales, project and service (all stages)" count={travel.project_travel.length} />
            <Table
              headers={['Request No.', 'Type', 'Stage', 'From', 'To', 'Destination', 'Project', 'Estimate', 'Actual Cost', 'Status']}
              emptyMsg="No trips linked to this customer, its opportunities or its projects"
              rows={(travel.project_travel || []).map(t => (
                <tr key={t.id}>
                  <TD primary>{t.request_number || t.id}</TD>
                  <TD>{t.travel_type || '—'}</TD>
                  <TD>{t.stage || '—'}</TD>
                  <TD>{fmtDate(t.from_date)}</TD>
                  <TD>{fmtDate(t.to_date)}</TD>
                  <TD>{t.destination || '—'}</TD>
                  <TD bold>{t.project_number || '—'}</TD>
                  <TD>{fmtINR(t.budget)}</TD>
                  <TD bold>{fmtINR(t.actual_cost)}</TD>
                  <td style={{ padding: '9px 14px', borderBottom: '1px solid #f8f8fc' }}><Badge status={t.status} /></td>
                </tr>
              ))}
            />
          </Card>
        </div>
      ) : <EmptyState icon="⏳" msg="Loading travel data…" />;

      // ── TIMELINE ──────────────────────────────────────────────────────────────
      case 'timeline': return (
        <div>
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginBottom: 20 }}>
            {Object.entries(EVENT_COLOR).map(([type, color]) => (
              <div key={type} style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                <span style={{ width: 10, height: 10, borderRadius: '50%', background: color, display: 'inline-block' }} />
                <span style={{ color: '#6b7280', textTransform: 'capitalize' }}>{type}</span>
              </div>
            ))}
          </div>
          {timeline ? <TimelineView events={timeline} /> : <EmptyState icon="⏳" msg="Loading timeline…" />}
        </div>
      );

      // ── CEO TRACEABILITY TEST ─────────────────────────────────────────────────
      case 'team': return <AccountTeamPanel accountId={core?.account?.id} />;

      case 'ceo': return (
        <OrderTrace
          onOpenJourney={setPage ? () => setPage('OrderJourney') : undefined}
          core={core}
          pipeline={pipeline}
          projects={projects}
          manufacturing={manufacturing ? { ...manufacturing, commissioning } : null}
          service={service}
          amc={amc}
          finance={{ total_revenue, outstanding_balance, lifetime_value }}
        />
      );

      default: return null;
    }
  }

  // First order = the earliest non-cancelled sales order (the pipeline call
  // returns all of them, uncapped). A customer billed directly with no sales
  // order falls back to their earliest invoice, labelled as such so the two are
  // never confused. "Customer since" is only when the record was created.
  const firstOrder = useMemo(() => {
    const ts = d => { const t = new Date(d).getTime(); return isNaN(t) ? null : t; };
    const earliest = rows => rows
      .map(r => ({ ...r, t: ts(r.date), c: ts(r.created) ?? 0 }))
      .filter(r => r.t != null)
      // Several orders often share one order date; the one entered first wins.
      .sort((a, b) => (a.t - b.t) || (a.c - b.c))[0] || null;
    const so = earliest((pipeline?.sales_orders || [])
      .filter(o => !/cancel/i.test(o.status || ''))
      .map(o => ({ date: o.order_date || o.created_at, created: o.created_at, ref: o.order_number, kind: 'order' })));
    if (so) return so;
    return earliest((core?.invoices || [])
      .filter(i => !/cancel|void/i.test(i.status || ''))
      .map(i => ({ date: i.created_at, ref: i.invoice_number, kind: 'invoice' })));
  }, [pipeline, core]);
  const firstOrderText = firstOrder
    ? `${fmtDate(firstOrder.date)}${firstOrder.ref ? ` · ${firstOrder.ref}` : ''}${firstOrder.kind === 'invoice' ? ' (invoice)' : ''}`
    : (loadingSections && !pipeline ? '…' : 'No orders yet');

  const hasData = !!core && !loadingCore && !error;
  const party   = core?.party;
  const account = core?.account;
  const currentTab = TABS.find(t => t.id === activeTab) || TABS[0];

  // Counts beside the section names, so you can see where the records are
  // before clicking. Only for sections whose data is already loaded.
  const navCounts = {
    contacts:   core?.contacts?.length,
    pipeline:   pipeline?.opportunities?.length,
    tenders:    tenders?.tenders?.length,
    commercial: (pipeline?.quotations?.length || 0) + (pipeline?.sales_orders?.length || 0),
    projects:   projects?.projects?.length,
    service:    service?.summary?.open_tickets,
    amc:        amc?.summary?.active_contracts,
  };

  const heroSubtitle = hasData
    ? [account?.industry, [party.city, party.state].filter(Boolean).join(', '),
       party.gstin ? `GSTIN ${party.gstin}` : null,
       account?.account_manager_name ? `Account manager: ${account.account_manager_name}` : null,
      ].filter(Boolean).join('  ·  ') || 'Customer'
    : 'Every customer, from first lead to AMC renewal, on one screen';

  const heroMeta = hasData ? [
    health && { value: `${health.score}/100`, label: `health · ${health.label}`,
      tone: health.score >= 75 ? 'good' : health.score >= 60 ? 'warn' : 'bad' },
    (account?.status || party.status) && { value: String(account?.status || party.status).replace(/_/g, ' '), label: 'status' },
    // Meta renders "<value> <label>", so the whole phrase goes in value.
    party.created_at && { value: `Customer since ${new Date(party.created_at).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' })}`, label: '' },
    firstOrder && { value: `First ${firstOrder.kind} ${fmtDate(firstOrder.date)}`, label: '' },
  ].filter(Boolean) : undefined;

  function openDrive() {
    const rootFolder = driveFolders?.folders?.find(f => f.folder_url);
    if (rootFolder?.folder_url) {
      const parts = rootFolder.folder_url.split('/');
      window.open(`https://drive.google.com/drive/folders/${parts[parts.length - 1]}`, '_blank', 'noopener,noreferrer');
    } else {
      openDriveFolder(driveFolders?.folders?.[0]?.folder_url);
    }
  }

  return (
    <PageShell className="c360" dock={<>
      <PageHero
        icon={LayoutDashboard}
        eyebrow={hasData ? 'CRM · Customer 360°' : 'CRM'}
        title={hasData ? (party.name || 'Unknown Customer') : 'Customer 360° Command Center'}
        subtitle={heroSubtitle}
        meta={heroMeta}
      />

      {/* Picker + quick actions stay frozen with the hero, so switching
          customer or raising a ticket never needs a scroll back up. */}
      <div className="c360-toolbar">
        <span className="c360-toolbar-label" id="c360-picker-label">Customer</span>
        <div className="c360-picker" aria-labelledby="c360-picker-label">
          <CustomerCombobox selected={selected} onSelect={handleSelect} onClear={handleClear} />
        </div>
        {loadingSections && (
          <span className="c360-loading" role="status"><span className="c360-spin" aria-hidden="true" />Loading sections…</span>
        )}
        {hasData && (
          <div className="c360-actions" role="group" aria-label="Quick actions">
            <ActionBtn icon={Lightbulb} label="Opportunity" title="New opportunity" onClick={() => navigateTo('OpportunitiesKanban')} />
            <ActionBtn icon={FilePlus}  label="Quotation"   title="New quotation"   onClick={() => navigateTo('Quotations')} />
            <ActionBtn icon={Building2} label="Project"     title="New project"     onClick={() => navigateTo('Projects')} />
            <ActionBtn icon={Ticket}    label="Ticket"      title="Raise a service ticket" onClick={() => navigateTo('AllTickets')} />
            <ActionBtn icon={RefreshCw} label="AMC"         title="Create AMC contract"    onClick={() => navigateTo('AMCManagement')} />
            {driveFolders?.provisioned
              ? <ActionBtn icon={FolderOpen} label="Drive" title="Open the customer's Google Drive folder" onClick={openDrive} />
              : <ActionBtn icon={FolderOpen} label={driveProvisioning ? 'Setting up…' : 'Set up Drive'}
                  title="Create the customer's Google Drive folder" disabled={driveProvisioning} onClick={handleProvisionDrive} />}
          </div>
        )}
      </div>
    </>}>

      {/* Nothing picked yet */}
      {!partyId && (
        <div className="c360-empty">
          <div className="c360-empty-icon"><Target size={28} aria-hidden="true" /></div>
          <h2>Pick a customer to begin</h2>
          <p>Choose a customer in the box above to see everything about them, from the first lead to the active AMC contracts.</p>
          <div className="c360-chips">
            {NAV_GROUPS.map(g => <span key={g.title}>{g.title}</span>)}
          </div>
        </div>
      )}

      {/* Failed */}
      {partyId && error && (
        <div className="c360-empty" style={{ borderColor: '#fecaca' }}>
          <div className="c360-empty-icon" style={{ background: '#fee2e2', color: C.red }}><AlertTriangle size={26} aria-hidden="true" /></div>
          <h2>Couldn't load this customer</h2>
          <p>{error}</p>
          <div className="c360-chips">
            <button type="button" className="pulse-btn-primary" onClick={() => loadAll(partyId)}>Retry</button>
          </div>
        </div>
      )}

      {/* First load */}
      {partyId && loadingCore && !error && (
        <div className="c360-empty" role="status">
          <span className="c360-spin c360-spin--lg" aria-hidden="true" style={{ marginBottom: 14 }} />
          <p>Loading customer profile…</p>
        </div>
      )}

      {hasData && (
        <>
          <StatBand>
            <Stat index={0} icon={IndianRupee} label="Total Revenue" value={fmtINR(core.total_revenue)} tone="success"
              onClick={() => setActiveTab('finance')} />
            <Stat index={1} icon={Wallet} label="Outstanding" value={fmtINR(core.outstanding_balance)}
              tone={core.outstanding_balance > 0 ? 'danger' : 'success'} warn={core.outstanding_balance > 0}
              onClick={() => setActiveTab('finance')} />
            <Stat index={2} icon={Briefcase} label="Lifetime Value" value={fmtINR(core.lifetime_value)} tone="primary"
              onClick={() => setActiveTab('finance')} />
            <Stat index={3} icon={TrendingUp} label="Pipeline" value={fmtINR(pipeline?.summary?.total_pipeline_value)} tone="info"
              loading={!pipeline && loadingSections}
              sub={pipeline?.summary?.win_rate != null ? `Win rate ${pipeline.summary.win_rate}%` : undefined}
              onClick={() => setActiveTab('pipeline')} />
            <Stat index={4} icon={Building2} label="Active Projects" value={projects?.summary?.active_projects || 0} tone="info"
              loading={!projects && loadingSections} onClick={() => setActiveTab('projects')} />
            <Stat index={5} icon={LifeBuoy} label="Open Tickets" value={service?.summary?.open_tickets || 0}
              tone={service?.summary?.open_tickets > 0 ? 'warning' : 'success'}
              loading={!service && loadingSections} onClick={() => setActiveTab('service')} />
            <Stat index={6} icon={RefreshCw} label="Active AMC" value={amc?.summary?.active_contracts || 0} tone="success"
              loading={!amc && loadingSections}
              sub={amc?.summary?.expiring_soon ? `${amc.summary.expiring_soon} expiring soon` : undefined}
              onClick={() => setActiveTab('amc')} />
            <Stat index={7} icon={HeartPulse} label="Health" value={health ? `${health.score}/100` : '—'}
              tone={!health ? 'neutral' : health.score >= 75 ? 'success' : health.score >= 60 ? 'warning' : 'danger'}
              loading={!health && loadingSections} sub={health ? `${health.label} · Grade ${health.grade}` : undefined}
              onClick={() => setActiveTab('overview')} />
          </StatBand>

          <div className="c360-layout">
            <SectionNav active={activeTab} onChange={setActiveTab} counts={navCounts} />
            <div className="c360-content" role="tabpanel" aria-label={currentTab.label}>
              <div className="c360-content-head">
                <span className="c360-crumb">{currentTab.group}</span>
                <ChevronRight size={14} color="#c4b5fd" aria-hidden="true" />
                <h2>{currentTab.label}</h2>
              </div>
              {renderTab()}
            </div>
          </div>
        </>
      )}
    </PageShell>
  );
}
