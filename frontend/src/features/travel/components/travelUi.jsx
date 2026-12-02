/**
 * travelUi.jsx — the small pieces every Travel Desk page shares (26 Nov 26):
 * a centred dialog, labelled fields, one status badge for every status the
 * module writes, a "give a reason" dialog for rejects / cancels / returns,
 * and pickers over the real customer / project / ticket / opportunity / trip
 * records (GET /travel/lookups/:kind) — these replaced free-text boxes that
 * never linked a trip or claim to anything.
 */
import { useState, useEffect } from 'react';
import { X } from 'lucide-react';
import api from '@/services/api/client';
import MasterSelect from '@/components/core/MasterSelect';
import VocabSelect from '@/components/core/VocabSelect';

export const inputStyle = {
  width: '100%', padding: '9px 12px', border: '1px solid #e5e7eb', borderRadius: 8,
  fontSize: 13, outline: 'none', boxSizing: 'border-box', background: '#fff',
};
export const labelStyle = { display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 5 };
export const sectionStyle = { fontSize: 12, fontWeight: 700, color: '#6B3FDB', textTransform: 'uppercase', letterSpacing: '0.5px', margin: '4px 0 12px' };
export const th = { padding: '10px 14px', textAlign: 'left', fontWeight: 600, color: '#374151', borderBottom: '1px solid #f0f0f4', whiteSpace: 'nowrap', fontSize: 12 };
export const td = { padding: '10px 14px', color: '#374151', verticalAlign: 'top' };
export const btn = (kind = 'secondary') => ({
  padding: kind === 'small' ? '4px 10px' : '9px 18px', borderRadius: 8, cursor: 'pointer',
  fontSize: kind === 'small' ? 11 : 13, fontWeight: 600,
  ...(kind === 'primary' ? { background: '#6B3FDB', color: '#fff', border: 'none' }
    : kind === 'danger' ? { background: '#fff', color: '#b91c1c', border: '1px solid #fecaca' }
    : kind === 'success' ? { background: '#16a34a', color: '#fff', border: 'none' }
    : kind === 'small' ? { background: '#f5f3ff', color: '#6B3FDB', border: 'none' }
    : { background: '#fff', color: '#374151', border: '1px solid #e5e7eb' }),
});

const TONES = {
  grey:   { bg: '#f3f4f6', color: '#374151' },
  purple: { bg: '#ede9fe', color: '#5b21b6' },
  blue:   { bg: '#dbeafe', color: '#1e40af' },
  green:  { bg: '#d1fae5', color: '#065f46' },
  red:    { bg: '#fee2e2', color: '#991b1b' },
  amber:  { bg: '#fef3c7', color: '#92400e' },
};
const STATUS_TONE = {
  Draft: 'grey', Pending: 'purple', Submitted: 'blue', Approved: 'green', Rejected: 'red', Cancelled: 'grey',
  'Pending Manager': 'blue', 'Pending Finance': 'purple', 'Finance Rejected': 'red', Disbursed: 'green',
  'Partially Settled': 'amber', Settled: 'grey',
  'Manager Approved': 'blue', 'Manager Rejected': 'red', 'Accounts Verified': 'blue', 'Accounts Rejected': 'red',
  'Mgmt Approved': 'purple', 'Mgmt Rejected': 'red', Paid: 'green', Closed: 'grey',
  Confirmed: 'green', Returned: 'amber', Completed: 'green',
};
export function StatusBadge({ status }) {
  const t = TONES[STATUS_TONE[status] || 'grey'];
  return (
    <span style={{ background: t.bg, color: t.color, padding: '3px 10px', borderRadius: 20, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }}>
      {status || '—'}
    </span>
  );
}

export function Dialog({ title, subtitle, width = 640, onClose, children, footer }) {
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}
         onClick={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div role="dialog" aria-modal="true" aria-label={title}
           style={{ background: '#fff', width, maxWidth: '100%', maxHeight: 'calc(100vh - 48px)', borderRadius: 14, display: 'flex', flexDirection: 'column', boxShadow: '0 20px 60px rgba(0,0,0,.2)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', padding: '20px 24px 12px', borderBottom: '1px solid #f3f4f6' }}>
          <div>
            <h2 style={{ fontSize: 17, fontWeight: 700, color: '#1f2937', margin: 0 }}>{title}</h2>
            {subtitle && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 4 }}>{subtitle}</div>}
          </div>
          <button aria-label="Close" onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#9ca3af' }}><X size={20} /></button>
        </div>
        <div style={{ padding: '16px 24px', overflowY: 'auto', flex: 1 }}>{children}</div>
        {footer && <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', padding: '14px 24px', borderTop: '1px solid #f3f4f6', flexWrap: 'wrap' }}>{footer}</div>}
      </div>
    </div>
  );
}

export function Field({ label, required, children, full, hint }) {
  return (
    <div style={full ? { gridColumn: '1/-1' } : undefined}>
      <label style={labelStyle}>{label}{required && ' *'}</label>
      {children}
      {hint && <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 4 }}>{hint}</div>}
    </div>
  );
}

export const grid2 = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14, marginBottom: 18 };

export function ErrorBox({ children }) {
  if (!children) return null;
  return <div role="alert" style={{ background: '#fee2e2', color: '#991b1b', padding: '10px 14px', borderRadius: 8, marginBottom: 14, fontSize: 13 }}>{children}</div>;
}

/** Detail grid of label/value pairs; empty values are skipped. */
export function Facts({ items }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, fontSize: 13 }}>
      {items.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => (
        <div key={k}>
          <div style={{ fontSize: 11, color: '#9ca3af', fontWeight: 600, textTransform: 'uppercase', marginBottom: 2 }}>{k}</div>
          <div style={{ fontWeight: 500, color: '#1f2937', wordBreak: 'break-word' }}>{v}</div>
        </div>
      ))}
    </div>
  );
}

/**
 * "Give a reason" dialog for reject / cancel / send-back. The reason is
 * required (the server refuses an empty one) unless `optional`.
 */
export function ReasonDialog({ title, label = 'Reason', confirmLabel = 'Confirm', danger = true, optional = false, onCancel, onConfirm }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const go = async () => {
    if (!optional && !text.trim()) { setErr('Please write a reason'); return; }
    setBusy(true); setErr('');
    try { await onConfirm(text.trim()); }
    catch (e) { setErr(e?.response?.data?.error || e?.message || 'Action failed'); setBusy(false); }
  };
  return (
    <Dialog title={title} width={460} onClose={onCancel} footer={<>
      <button style={btn()} onClick={onCancel} disabled={busy}>Back</button>
      <button style={btn(danger ? 'danger' : 'primary')} onClick={go} disabled={busy}>{busy ? 'Saving…' : confirmLabel}</button>
    </>}>
      <ErrorBox>{err}</ErrorBox>
      <label style={labelStyle}>{label}{!optional && ' *'}</label>
      <textarea autoFocus rows={3} value={text} onChange={(e) => setText(e.target.value)} style={{ ...inputStyle, resize: 'vertical' }} />
    </Dialog>
  );
}

/**
 * A picker over one of the travel lookups. `kind` is customers | projects |
 * tickets | opportunities | employees | trips; `forWhat` narrows trips
 * (claim | advance | booking | visit). onRows hands the loaded rows back so a
 * page can read the chosen trip's details.
 */
export function LookupSelect({ kind, forWhat, query, value, onChange, onRows, placeholder, disabled, ariaLabel }) {
  const qs = new URLSearchParams({ ...(kind === 'trips' && forWhat ? { for: forWhat } : {}), ...(query || {}) }).toString();
  const endpoint = `/travel/lookups/${kind}${qs ? `?${qs}` : ''}`;
  return (
    <MasterSelect
      endpoint={endpoint}
      label={{ customers: 'Customer', projects: 'Project', tickets: 'Service ticket', opportunities: 'Opportunity', employees: 'Employee', trips: 'Trip',
               vendors: 'Supplier', 'purchase-orders': 'Purchase order' }[kind]}
      value={value ?? ''}
      onChange={(v) => onChange(v === '' || v == null ? '' : v)}
      onListChange={onRows}
      optionValue="id"
      optionLabel={(r) => r.name}
      allowAdd={false}
      searchable
      disabled={disabled}
      placeholder={placeholder || '— None —'}
      selectStyle={inputStyle}
      ariaLabel={ariaLabel}
    />
  );
}

export const apiError = (e, fallback = 'Something went wrong') => e?.response?.data?.error || e?.message || fallback;

/**
 * What a trip is FOR (mirrors backend travelPurpose.js). It decides the record
 * the trip must be linked to, so its cost reaches Project 360 / Customer 360 /
 * Vendor 360, and the stage Project 360 shows it under.
 */
export const TRIP_FOR = [
  { key: 'sales',    label: 'Sales / customer', stage: 'Pre-sales',   needs: 'Pick the customer or the opportunity' },
  { key: 'project',  label: 'Project',          stage: 'Execution',   needs: 'Pick the project' },
  { key: 'service',  label: 'Service / AMC',    stage: 'After-sales', needs: 'Pick the service ticket, project or customer' },
  { key: 'supplier', label: 'Supplier visit',   stage: 'Procurement', needs: 'Pick the supplier' },
  { key: 'internal', label: 'Internal',         stage: 'Internal',    needs: null },
];
export const TRIP_FOR_LABEL = Object.fromEntries(TRIP_FOR.map(p => [p.key, p.label]));
export const TYPE_FOR = {
  'Sales Visit': 'sales', 'Customer Meeting': 'sales', 'Tender Discussion': 'sales',
  'Site Survey': 'project', 'Application Engineering': 'project', 'Design Discussion': 'project',
  'FAT Support': 'project', 'Installation': 'project', 'Commissioning': 'project',
  'Service Visit': 'service', 'AMC Visit': 'service',
  'Supplier Visit': 'supplier', 'Vendor Audit': 'supplier', 'Material Inspection': 'supplier', 'Expediting': 'supplier',
  'Training': 'internal', 'Internal Meeting': 'internal',
};
/** True when the trip form has the link its purpose needs (same rule as the server). */
export function purposeLinked(f) {
  switch (f.trip_for) {
    case 'sales': return !!(f.customer_id || f.opportunity_id);
    case 'project': return !!f.project_id;
    case 'service': return !!(f.service_ticket_id || f.project_id || f.customer_id);
    case 'supplier': return !!f.vendor_id;
    case 'internal': return true;
    default: return false;
  }
}

const PURPOSE_TONE = { sales: 'purple', project: 'green', service: 'amber', supplier: 'blue', internal: 'grey' };
export function PurposeBadge({ tripFor }) {
  if (!tripFor) return null;
  const t = TONES[PURPOSE_TONE[tripFor] || 'grey'];
  return <span style={{ background: t.bg, color: t.color, padding: '2px 8px', borderRadius: 20, fontSize: 10, fontWeight: 600, whiteSpace: 'nowrap' }}>{TRIP_FOR_LABEL[tripFor] || tripFor}</span>;
}

/** "Linked to" text for a row: supplier for supplier visits, else customer / project. */
export function linkedText(r) {
  const parts = r.trip_for === 'supplier'
    ? [r.vendor_name || r.trip_vendor_name, r.supplier_po_number, r.project_number]
    : [r.customer_name, r.project_number, r.opportunity_ref];
  return parts.filter(Boolean).join(' · ');
}

/** Segmented "Travelling for" chooser. */
export function PurposePicker({ value, onChange }) {
  return (
    <div role="radiogroup" aria-label="Travelling for" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {TRIP_FOR.map(p => (
        <button key={p.key} type="button" role="radio" aria-checked={value === p.key} onClick={() => onChange(p.key)}
          style={{ ...btn(), padding: '7px 12px', fontSize: 12, ...(value === p.key ? { background: '#6B3FDB', color: '#fff', borderColor: '#6B3FDB' } : {}) }}>
          {p.label}
        </button>
      ))}
    </div>
  );
}

export const EMPTY_FILTERS = { trip_for: '', travel_type: '', project_id: '', customer_id: '', vendor_id: '', from: '', to: '' };
/** Drop empty filter values so they are not sent as query params. */
export const filterParams = (f) => Object.fromEntries(Object.entries(f || {}).filter(([, v]) => v !== '' && v != null));

/**
 * One filter bar for every travel list: purpose, travel type, project,
 * customer, supplier and a date window. `fields` picks which to show.
 */
export function TripFilterBar({ value, onChange, fields = ['trip_for', 'travel_type', 'project_id', 'customer_id', 'vendor_id', 'dates'], dateLabel = 'Travel dates' }) {
  const set = (k, v) => onChange({ ...value, [k]: v });
  const active = Object.entries(value || {}).some(([, v]) => v !== '' && v != null);
  const cell = { minWidth: 170, flex: '1 1 170px' };
  return (
    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 14, padding: 12, background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12 }}>
      {fields.includes('trip_for') && (
        <div style={cell}><label style={labelStyle}>Travelling for</label>
          <select value={value.trip_for || ''} onChange={e => set('trip_for', e.target.value)} style={inputStyle} aria-label="Filter by purpose">
            <option value="">All purposes</option>
            {TRIP_FOR.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
          </select></div>
      )}
      {fields.includes('travel_type') && (
        <div style={cell}><label style={labelStyle}>Travel type</label>
          <VocabSelect vocab="travel-types" value={value.travel_type || ''} onChange={v => set('travel_type', v || '')} placeholder="All types" allowAdd={false} selectStyle={inputStyle} ariaLabel="Filter by travel type" /></div>
      )}
      {fields.includes('project_id') && (
        <div style={cell}><label style={labelStyle}>Project</label>
          <LookupSelect kind="projects" value={value.project_id} onChange={v => set('project_id', v)} placeholder="All projects" ariaLabel="Filter by project" /></div>
      )}
      {fields.includes('customer_id') && (
        <div style={cell}><label style={labelStyle}>Customer</label>
          <LookupSelect kind="customers" value={value.customer_id} onChange={v => set('customer_id', v)} placeholder="All customers" ariaLabel="Filter by customer" /></div>
      )}
      {fields.includes('vendor_id') && (
        <div style={cell}><label style={labelStyle}>Supplier</label>
          <LookupSelect kind="vendors" value={value.vendor_id} onChange={v => set('vendor_id', v)} placeholder="All suppliers" ariaLabel="Filter by supplier" /></div>
      )}
      {fields.includes('dates') && (<>
        <div style={{ ...cell, minWidth: 140, flex: '0 1 150px' }}><label style={labelStyle}>{dateLabel} from</label>
          <input type="date" value={value.from || ''} onChange={e => set('from', e.target.value)} style={inputStyle} aria-label="From date" /></div>
        <div style={{ ...cell, minWidth: 140, flex: '0 1 150px' }}><label style={labelStyle}>to</label>
          <input type="date" value={value.to || ''} min={value.from || undefined} onChange={e => set('to', e.target.value)} style={inputStyle} aria-label="To date" /></div>
      </>)}
      {active && <button style={{ ...btn(), padding: '9px 12px' }} onClick={() => onChange({ ...EMPTY_FILTERS })}>Clear filters</button>}
    </div>
  );
}

/**
 * Hand a decision to another employee (trip, advance's manager step, claim's
 * manager step). Searches the same delegate list the Approval Center uses;
 * `onPick(employeeId)` performs the delegate call.
 */
export function DelegateDialog({ title = 'Delegate this approval', onCancel, onPick }) {
  const [q, setQ] = useState('');
  const [list, setList] = useState([]);
  const [pick, setPick] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      api.get('/approvals/delegates', { params: { q } })
        .then(r => { if (live) setList(Array.isArray(r.data) ? r.data : []); })
        .catch(() => { if (live) setList([]); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q]);
  const go = async () => {
    if (!pick) { setErr('Choose who should decide'); return; }
    setBusy(true); setErr('');
    try { await onPick(pick.id, pick.name); }
    catch (e) { setErr(apiError(e, 'Could not delegate')); setBusy(false); }
  };
  return (
    <Dialog title={title} width={460} onClose={onCancel} footer={<>
      <button style={btn()} onClick={onCancel} disabled={busy}>Back</button>
      <button style={btn('primary')} onClick={go} disabled={busy || !pick}>{busy ? 'Saving…' : `Delegate${pick ? ' to ' + pick.name : ''}`}</button>
    </>}>
      <ErrorBox>{err}</ErrorBox>
      <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search a colleague by name" style={inputStyle} aria-label="Search colleague" />
      <div style={{ maxHeight: 240, overflowY: 'auto', marginTop: 10, border: '1px solid #f0f0f4', borderRadius: 8 }}>
        {list.length === 0 && <div style={{ padding: 14, fontSize: 12, color: '#9ca3af' }}>No matches</div>}
        {list.map(p => (
          <button key={p.id} onClick={() => setPick(p)}
            style={{ display: 'block', width: '100%', textAlign: 'left', padding: '8px 12px', border: 'none', borderBottom: '1px solid #f9fafb', cursor: 'pointer', fontSize: 13,
              background: pick?.id === p.id ? '#f5f3ff' : '#fff', color: '#1f2937' }}>
            {p.name}{p.department && <span style={{ color: '#9ca3af', fontSize: 11 }}> · {p.department}</span>}
          </button>
        ))}
      </div>
    </Dialog>
  );
}


/**
 * Open an uploaded file (a claim bill, 27 Nov 26). A stored upload
 * (/uploads/<name>) is served only by GET /files/<name>, which needs the login
 * token — a plain link sends none — so it is fetched and shown from a blob.
 * An https URL (storage bucket / Drive) opens directly.
 */
export async function openStoredFile(url, onError) {
  if (!url) return;
  if (/^https?:\/\//i.test(url)) { window.open(url, '_blank', 'noopener'); return; }
  const name = String(url).split('/').pop();
  const tab = window.open('', '_blank');   // opened inside the click, so it is not blocked
  try {
    const res = await api.get(`/files/${encodeURIComponent(name)}`, { params: { disposition: 'inline' }, responseType: 'blob' });
    const href = URL.createObjectURL(res.data);
    if (tab) tab.location.href = href; else window.open(href, '_blank');
    setTimeout(() => URL.revokeObjectURL(href), 60000);
  } catch (e) {
    if (tab) tab.close();
    onError?.(e?.response?.status === 403 ? 'You do not have access to this bill' : 'Could not open the bill');
  }
}
