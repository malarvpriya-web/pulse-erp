import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Plus, Search, X, CheckCircle, AlertTriangle, Eye,
  Download, Upload, Phone, Mail, MapPin, Building2,
  TrendingUp, TrendingDown, IndianRupee, FileText,
  Edit2, ToggleLeft, ToggleRight, Trash2, Printer, RefreshCw,
  Users, ShoppingCart, ArrowUpRight, Globe,
  CreditCard, Calendar, AlertCircle, LayoutDashboard, Truck, ExternalLink,
} from 'lucide-react';
import {
  listPartiesStrict, createParty, updateParty, deleteParty, checkPartyDuplicate, setPartyCredit,
  getPartyLedger, getPartyAgeing, importParties,
  getPartyDocuments, uploadPartyDocument, downloadPartyDocument, deletePartyDocument,
} from '../services/financeService';
import { fmt, fmtFull, today } from '../financeUtils';
import { validateGSTIN, gstinToState } from '@/utils/gstinValidation';
import './Parties.css';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { usePageAccess } from '@/hooks/usePageAccess';
import { PageHero, PageShell, rowOpen } from '@/components/pulse-ui';
import VocabSelect from '@/components/core/VocabSelect';

/**
 * Finance → Customers & Suppliers (rebuilt 2 Dec 26).
 *
 * What changed, and why:
 *  · Balances come from the server's two rules — receivable = Receivables'
 *    open invoices, payable = Payables' approved bills net of debit notes. The
 *    page used to show invoice balance for every party, so every supplier and
 *    the Total AP card read ₹0 while ₹1,68,700 of bills were open.
 *  · The list is loaded once and filtered here, so the type chips, the cards
 *    and the table always count the same rows (the type filter used to refetch,
 *    and the Suppliers chip then counted only "Both" parties).
 *  · Edit sends only what changed (a real PATCH) and the party type can change;
 *    it used to be ignored. Activate/Deactivate reports a failure instead of
 *    flipping the switch anyway.
 *  · Same GSTIN or name as an existing party is caught while typing and on Save.
 *  · Ledger = every document (invoices, receipts, credit notes, bills, payments,
 *    debit notes) with a running balance and a date range; Ageing shows both
 *    sides; Documents really uploads (the route never existed before).
 *  · More filters: state, industry, balance (owes us / we owe / overdue / over
 *    credit limit / missing GSTIN), sort; row click opens the party.
 */

const INDIAN_STATES = [
  'Andhra Pradesh','Arunachal Pradesh','Assam','Bihar','Chhattisgarh','Goa','Gujarat',
  'Haryana','Himachal Pradesh','Jharkhand','Karnataka','Kerala','Madhya Pradesh',
  'Maharashtra','Manipur','Meghalaya','Mizoram','Nagaland','Odisha','Punjab',
  'Rajasthan','Sikkim','Tamil Nadu','Telangana','Tripura','Uttar Pradesh','Uttarakhand',
  'West Bengal','Andaman and Nicobar Islands','Chandigarh',
  'Dadra and Nagar Haveli and Daman and Diu','Delhi','Jammu and Kashmir',
  'Ladakh','Lakshadweep','Puducherry',
];
const COUNTRIES = ['India','USA','UAE','UK','Singapore','Germany','Japan','Australia','Canada','Other'];
const CURRENCIES = [['INR','INR — Indian Rupee'],['USD','USD — US Dollar'],['EUR','EUR — Euro'],['GBP','GBP — British Pound'],['AED','AED — UAE Dirham'],['SGD','SGD — Singapore Dollar']];
const PAYMENT_TERMS = [
  { value: 0, label: 'Due on Receipt' }, { value: 7, label: 'Net 7' }, { value: 15, label: 'Net 15' },
  { value: 30, label: 'Net 30' }, { value: 45, label: 'Net 45' }, { value: 60, label: 'Net 60' }, { value: 90, label: 'Net 90' },
];
const DESIGNATIONS = ['CEO','CTO','CFO','COO','CMO','Director','VP','General Manager','Manager','Senior Manager','Deputy Manager','Assistant Manager','Team Lead','Senior Engineer','Engineer','Analyst','Consultant','Accountant','Purchase Head','Executive','Officer','Supervisor','Proprietor','Partner','Other'];
const BALANCE_FILTERS = [
  { value: '',            label: 'Any balance' },
  { value: 'receivable',  label: 'Owes us (receivable)' },
  { value: 'payable',     label: 'We owe (payable)' },
  { value: 'overdue',     label: 'Overdue (either side)' },
  { value: 'over_limit',  label: 'Over credit limit' },
  { value: 'on_hold',     label: 'On credit hold' },
  { value: 'no_gstin',    label: 'GSTIN missing' },
  { value: 'msme',        label: 'MSME suppliers' },
];
const SORTS = [
  { value: 'name',        label: 'Name A–Z' },
  { value: 'code',        label: 'Code' },
  { value: 'receivable',  label: 'Receivable — highest' },
  { value: 'payable',     label: 'Payable — highest' },
  { value: 'activity',    label: 'Last activity — newest' },
  { value: 'created',     label: 'Recently added' },
];
const CSV_TEMPLATE_HEADERS = [
  'name','type','contact_person','designation','email','phone','mobile','website','gstin','pan','msme_number',
  'industry','billing_address','city','state','pincode','country','payment_terms','credit_limit','currency',
  'bank_name','account_number','ifsc_code','notes',
];
const AGEING_BUCKETS = [
  { key: 'current', label: 'Not yet due', color: '#10b981' },
  { key: '1_30',    label: '1–30 days',   color: '#7c5cf0' },
  { key: '31_60',   label: '31–60 days',  color: '#d97706' },
  { key: '61_90',   label: '61–90 days',  color: '#ef4444' },
  { key: 'over_90', label: 'Over 90 days', color: '#991b1b' },
];

const emptyForm = () => ({
  party_type: 'Customer', name: '', contact_person: '', designation: '',
  email: '', phone: '', mobile: '', website: '',
  address: '', city: '', state: '', pincode: '', country: 'India',
  gstin: '', pan: '', msme_number: '',
  industry: '', credit_limit: '', payment_terms: 30, currency: 'INR',
  bank_name: '', bank_account: '', ifsc: '',
  notes: '', is_active: true,
});
const FORM_KEYS = Object.keys(emptyForm());

const isCustomerSide = (p) => ['Customer', 'Both'].includes(p?.party_type);
const isSupplierSide = (p) => ['Supplier', 'Both'].includes(p?.party_type);
const isInactive = (p) => p.is_active === false;
const termsLabel = (d) => PAYMENT_TERMS.find(t => t.value === Number(d))?.label || (d == null ? '—' : `Net ${d}`);
const fmtDate = (d) => (d ? new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—');
const fmtSize = (b) => (b == null ? '' : b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const drcr = (n) => `${fmtFull(Math.abs(n || 0))} ${n > 0 ? 'Dr' : n < 0 ? 'Cr' : ''}`.trim();
const errMsg = (err, fallback) => err?.response?.data?.error || fallback;

/** RFC-4180-ish: quoted fields may hold commas, quotes ("") and line breaks. */
function parseCSV(text) {
  const rows = []; let row = []; let field = ''; let q = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows.filter(r => r.some(v => v.trim() !== ''));
  if (!head) return [];
  const keys = head.map(h => h.trim().toLowerCase().replace(/\s+/g, '_'));
  return body.map(r => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()]))).filter(r => r.name);
}
const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
function downloadCsv(name, rows) {
  const blob = new Blob(['\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

const TypeBadge = ({ type }) => {
  const map = { Customer: ['#dbeafe', '#1d4ed8'], Supplier: ['#dcfce7', '#15803d'], Both: ['#ede9fe', '#5b21b6'] };
  const [bg, color] = map[type] || map.Customer;
  return <span className="pt-type-badge" style={{ background: bg, color }}>{type}</span>;
};
const Avatar = ({ party, big }) => {
  const map = { Customer: ['#dbeafe', '#1d4ed8'], Supplier: ['#dcfce7', '#15803d'], Both: ['#ede9fe', '#5b21b6'] };
  const [bg, color] = map[party.party_type] || map.Customer;
  return <div className={big ? 'pt-view-avatar' : 'pt-name-avatar'} style={{ background: bg, color }}>{(party.name || '?').charAt(0).toUpperCase()}</div>;
};
const CreditBar = ({ pct }) => (
  <div className="pt-credit-cell">
    <div className="pt-credit-bar-wrap">
      <div className="pt-credit-bar" style={{ width: `${Math.min(pct, 100)}%`, background: pct > 100 ? '#991b1b' : pct > 80 ? '#ef4444' : pct > 60 ? '#d97706' : '#10b981' }} />
    </div>
    <span className={`pt-credit-pct${pct > 100 ? ' pt-over' : ''}`}>{pct}%</span>
  </div>
);
const Field = ({ label, error, hint, children, span }) => (
  <div className={`pt-field${span ? ' pt-field-span2' : ''}`}>
    <label>{label}</label>
    {children}
    {error ? <span className="pt-field-error">{error}</span> : hint ? <span className="pt-field-hint">{hint}</span> : null}
  </div>
);

export default function Parties() {
  const navigate = useNavigate();
  const { readOnly } = usePageAccess();
  const [parties, setParties] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [toast, setToast] = useState(null);

  // filters
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('active');   // active | inactive | all
  const [stateFilter, setStateFilter] = useState('');
  const [industryFilter, setIndustryFilter] = useState('');
  const [balanceFilter, setBalanceFilter] = useState('');
  const [sortBy, setSortBy] = useState('name');

  // dialogs
  const [viewId, setViewId] = useState(null);
  const [viewTab, setViewTab] = useState('overview');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState(null);        // party being edited, or null for Add
  const [form, setForm] = useState(emptyForm());
  const [fieldErrors, setFieldErrors] = useState({});
  const [dupWarning, setDupWarning] = useState(null);  // { on, party }
  const [confirmDup, setConfirmDup] = useState(null);  // server 409 DUPLICATE_NAME awaiting "save anyway"
  const [submitting, setSubmitting] = useState(false);
  const [customTerms, setCustomTerms] = useState(false);
  const [deactivateTarget, setDeactivateTarget] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [importOpen, setImportOpen] = useState(false);

  const showToast = (msg, type = 'success') => { setToast({ msg, type }); setTimeout(() => setToast(null), 4000); };

  const load = useCallback(async () => {
    setLoading(true); setLoadError('');
    try {
      const rows = await listPartiesStrict();
      setParties(Array.isArray(rows) ? rows : []);
    } catch (err) {
      setLoadError(errMsg(err, 'Could not load customers and suppliers'));
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const viewParty = useMemo(() => parties.find(p => p.id === viewId) || null, [parties, viewId]);
  const replaceParty = (row) => setParties(ps => ps.some(p => p.id === row.id) ? ps.map(p => (p.id === row.id ? row : p)) : [...ps, row]);

  // ── derived ──────────────────────────────────────────────────────────────
  const scoped = statusFilter === 'all' ? parties
    : parties.filter(p => (statusFilter === 'inactive' ? isInactive(p) : !isInactive(p)));
  const stateOptions = useMemo(() => [...new Set(parties.map(p => p.state).filter(Boolean))].sort(), [parties]);
  const industryOptions = useMemo(() => [...new Set(parties.map(p => p.industry).filter(Boolean))].sort(), [parties]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const rows = scoped.filter(p => {
      if (typeFilter === 'Customer' && !isCustomerSide(p)) return false;
      if (typeFilter === 'Supplier' && !isSupplierSide(p)) return false;
      if (typeFilter === 'Both' && p.party_type !== 'Both') return false;
      if (stateFilter && p.state !== stateFilter) return false;
      if (industryFilter && p.industry !== industryFilter) return false;
      if (balanceFilter === 'receivable' && !(p.receivable > 0)) return false;
      if (balanceFilter === 'payable' && !(p.payable > 0)) return false;
      if (balanceFilter === 'overdue' && !(p.receivable_overdue > 0 || p.payable_overdue > 0)) return false;
      if (balanceFilter === 'over_limit' && p.credit_status !== 'exceeded') return false;
      if (balanceFilter === 'on_hold' && !p.credit_hold) return false;
      if (balanceFilter === 'no_gstin' && p.gstin) return false;
      if (balanceFilter === 'msme' && !(isSupplierSide(p) && p.msme_number)) return false;
      if (!q) return true;
      return [p.name, p.party_code, p.email, p.contact_person, p.gstin, p.pan, p.phone, p.mobile, p.city]
        .some(v => String(v || '').toLowerCase().includes(q));
    });
    const by = {
      name: (a, b) => a.name.localeCompare(b.name),
      code: (a, b) => String(a.party_code).localeCompare(String(b.party_code), undefined, { numeric: true }),
      receivable: (a, b) => b.receivable - a.receivable,
      payable: (a, b) => b.payable - a.payable,
      activity: (a, b) => String(b.last_activity || '').localeCompare(String(a.last_activity || '')),
      created: (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')),
    }[sortBy];
    return [...rows].sort(by);
  }, [scoped, search, typeFilter, stateFilter, industryFilter, balanceFilter, sortBy]);

  // Summary cards describe the master data, not the current view: a balance owed
  // by a deactivated party is still owed. Only the headline counts drop the
  // deactivated tail, which is called out beside them.
  const customers = parties.filter(isCustomerSide);
  const suppliers = parties.filter(isSupplierSide);
  const sum = (rows, k) => rows.reduce((s, p) => s + (Number(p[k]) || 0), 0);
  const totalAR = sum(parties, 'receivable');
  const totalAP = sum(parties, 'payable');
  const overdueAR = sum(parties, 'receivable_overdue');
  const overdueAP = sum(parties, 'payable_overdue');
  const overLimit = parties.filter(p => isCustomerSide(p) && p.credit_status === 'exceeded').length;
  const onHold = parties.filter(p => p.credit_hold).length;
  const inactiveCount = parties.filter(isInactive).length;
  const extraFilters = !!(search || typeFilter || stateFilter || industryFilter || balanceFilter);
  const clearFilters = () => { setSearch(''); setTypeFilter(''); setStateFilter(''); setIndustryFilter(''); setBalanceFilter(''); setStatusFilter('active'); };

  // ── form ─────────────────────────────────────────────────────────────────
  const openCreate = () => {
    setEditing(null); setForm(emptyForm()); setFieldErrors({}); setDupWarning(null); setCustomTerms(false); setFormOpen(true);
  };
  const openEdit = (party) => {
    const f = emptyForm();
    for (const k of FORM_KEYS) if (party[k] !== undefined && party[k] !== null) f[k] = party[k];
    setEditing(party); setForm(f); setFieldErrors({}); setDupWarning(null);
    setCustomTerms(!PAYMENT_TERMS.some(t => t.value === Number(f.payment_terms)));
    setFormOpen(true);
  };
  const closeForm = () => { setFormOpen(false); setEditing(null); setConfirmDup(null); };
  const set = (k, v) => { setForm(f => ({ ...f, [k]: v })); setFieldErrors(e => ({ ...e, [k]: undefined })); };

  const handleGstin = (v) => {
    const val = v.toUpperCase().replace(/\s/g, '');
    setForm(f => {
      const next = { ...f, gstin: val };
      if (val.length >= 2 && gstinToState(val)) next.state = gstinToState(val);
      if (val.length === 15 && !f.pan) next.pan = val.slice(2, 12);
      return next;
    });
    const r = val ? validateGSTIN(val) : { valid: true };
    setFieldErrors(e => ({ ...e, gstin: r.valid ? undefined : r.error }));
  };

  // Warn while typing — before Save — when the name or GSTIN is already taken.
  const dupTimer = useRef(null);
  useEffect(() => {
    if (!formOpen) return undefined;
    clearTimeout(dupTimer.current);
    const name = form.name.trim();
    const gstin = form.gstin.length === 15 ? form.gstin : '';
    if (name.length < 3 && !gstin) { setDupWarning(null); return undefined; }
    dupTimer.current = setTimeout(async () => {
      try {
        const d = await checkPartyDuplicate({ name: name || undefined, gstin: gstin || undefined, exclude_id: editing?.id });
        setDupWarning(d);
      } catch { setDupWarning(null); }
    }, 450);
    return () => clearTimeout(dupTimer.current);
  }, [form.name, form.gstin, formOpen, editing]);

  const clientCheck = () => {
    const e = {};
    if (!form.name.trim()) e.name = 'Party name is required';
    if (form.gstin && !validateGSTIN(form.gstin).valid) e.gstin = validateGSTIN(form.gstin).error;
    if (form.pan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(form.pan)) e.pan = 'PAN is not valid (e.g. AABCA1234C)';
    if (form.gstin?.length === 15 && form.pan && form.gstin.slice(2, 12) !== form.pan) e.pan = `PAN does not match the GSTIN (${form.gstin.slice(2, 12)})`;
    if (form.ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(form.ifsc)) e.ifsc = 'IFSC is not valid (e.g. HDFC0001234)';
    if (form.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) e.email = 'E-mail address is not valid';
    if (form.pincode && (form.country || 'India') === 'India' && !/^[1-9][0-9]{5}$/.test(form.pincode)) e.pincode = 'PIN code must be 6 digits';
    const t = Number(form.payment_terms);
    if (!Number.isInteger(t) || t < 0 || t > 365) e.payment_terms = 'Whole days, 0–365';
    if (form.credit_limit !== '' && form.credit_limit != null && !(Number(form.credit_limit) >= 0)) e.credit_limit = 'Cannot be negative';
    setFieldErrors(e);
    return Object.keys(e).length === 0;
  };

  const handleSubmit = async (confirmDuplicate = false) => {
    if (!clientCheck()) { showToast('Fix the highlighted fields', 'error'); return; }
    setSubmitting(true);
    try {
      let saved;
      if (editing) {
        // Only what changed — so a field nobody touched is never rewritten.
        const patch = {};
        for (const k of FORM_KEYS) {
          const was = editing[k] ?? emptyForm()[k];
          const now = form[k];
          const numeric = k !== 'credit_limit' && (typeof now === 'number' || typeof was === 'number');
          if (numeric ? Number(now || 0) !== Number(was || 0) : String(now ?? '') !== String(was ?? '')) patch[k] = k === 'credit_limit' && now === '' ? null : now;
        }
        if (!Object.keys(patch).length) { closeForm(); return; }
        saved = await updateParty(editing.id, { ...patch, ...(confirmDuplicate ? { confirm_duplicate: true } : {}) });
        showToast(`${saved.name} updated`);
      } else {
        saved = await createParty({ ...form, credit_limit: form.credit_limit === '' ? null : form.credit_limit, ...(confirmDuplicate ? { confirm_duplicate: true } : {}) });
        showToast(`${saved.name} created — ${saved.party_code}`);
      }
      replaceParty(saved);
      closeForm();
    } catch (err) {
      const data = err?.response?.data || {};
      if (data.code === 'DUPLICATE_NAME') { setConfirmDup(data); return; }
      if (Array.isArray(data.errors)) setFieldErrors(Object.fromEntries(data.errors.map(e => [e.field, e.message])));
      if (data.code === 'DUPLICATE_GSTIN') setFieldErrors(e => ({ ...e, gstin: data.error }));
      if (data.code === 'TYPE_IN_USE') setFieldErrors(e => ({ ...e, party_type: data.error }));
      showToast(data.error || 'Save failed', 'error');
    } finally { setSubmitting(false); }
  };

  // ── status / delete ──────────────────────────────────────────────────────
  const setActive = async (party, active) => {
    try {
      const saved = await updateParty(party.id, { is_active: active });
      replaceParty(saved);
      showToast(active ? `${party.name} activated` : `${party.name} deactivated${statusFilter === 'active' ? ' — hidden from the Active list' : ''}`);
    } catch (err) {
      showToast(errMsg(err, 'Could not change the status'), 'error');
    }
  };
  const toggleStatus = (party) => (party.is_active === false ? setActive(party, true) : setDeactivateTarget(party));
  const confirmDelete = async () => {
    const party = deleteTarget; setDeleteTarget(null);
    try {
      await deleteParty(party.id);
      setParties(ps => ps.filter(p => p.id !== party.id));
      if (viewId === party.id) setViewId(null);
      showToast(`${party.name} deleted`);
    } catch (err) { showToast(errMsg(err, 'Delete failed'), 'error'); }
  };

  const openView = (party, tab = 'overview') => { setViewId(party.id); setViewTab(tab); };

  // ── export ───────────────────────────────────────────────────────────────
  const handleExport = () => {
    const header = ['party_code', ...CSV_TEMPLATE_HEADERS.slice(0, 1), 'type', ...CSV_TEMPLATE_HEADERS.slice(2), 'receivable', 'receivable_overdue', 'payable', 'payable_overdue', 'status'];
    const rows = filtered.map(p => [
      p.party_code, p.name, p.party_type, p.contact_person, p.designation, p.email, p.phone, p.mobile, p.website,
      p.gstin, p.pan, p.msme_number, p.industry, p.address, p.city, p.state, p.pincode, p.country,
      p.payment_terms, p.credit_limit ?? '', p.currency, p.bank_name, p.bank_account, p.ifsc, p.notes,
      p.receivable, p.receivable_overdue, p.payable, p.payable_overdue, isInactive(p) ? 'Inactive' : 'Active',
    ]);
    downloadCsv(`customers-suppliers-${today()}.csv`, [header, ...rows]);
  };

  return (
    <PageShell dock={
      <PageHero
        icon={IndianRupee}
        eyebrow="Finance"
        title="Customers & Suppliers"
        subtitle="One master for everyone we sell to and buy from — balances, ledger, ageing and documents"
        actions={<>
          {!readOnly && (
            <button className="plh-cta plh-cta--ghost" onClick={() => setImportOpen(true)}><Upload size={14} /> Import</button>
          )}
          <button className="plh-cta plh-cta--ghost" onClick={handleExport} disabled={!filtered.length}><Download size={14} /> Export</button>
          {!readOnly && <button className="plh-cta" onClick={openCreate}><Plus size={15} /> Add Party</button>}
        </>}
      />
    }>
      <ConfirmDialog
        open={deactivateTarget !== null}
        title="Deactivate party"
        message={`Deactivate "${deactivateTarget?.name}"? It stays on every past document and in reports, but is hidden from the active list. You can reactivate it any time.`}
        confirmLabel="Deactivate"
        variant="warning"
        onConfirm={() => { const p = deactivateTarget; setDeactivateTarget(null); setActive(p, false); }}
        onCancel={() => setDeactivateTarget(null)}
      />
      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete party"
        message={`Delete "${deleteTarget?.name}" (${deleteTarget?.party_code})? Nothing refers to it yet, so it can be removed. This cannot be undone from the screen.`}
        confirmLabel="Delete"
        variant="danger"
        onConfirm={confirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />

      {toast && (
        <div className={`pt-toast pt-toast-${toast.type}`}>
          {toast.type === 'success' ? <CheckCircle size={14} /> : <AlertTriangle size={14} />}
          {toast.msg}
        </div>
      )}

      {/* Summary cards */}
      <div className="pt-summary">
        <div className={`pt-sum-card pt-sum-blue${typeFilter === 'Customer' ? ' pt-sum-active' : ''}`} onClick={() => setTypeFilter(typeFilter === 'Customer' ? '' : 'Customer')}>
          <div className="pt-sum-icon"><Users size={18} /></div>
          <div>
            <p className="pt-sum-label">Customers</p>
            <p className="pt-sum-val">
              {customers.filter(p => !isInactive(p)).length}
              {customers.some(isInactive) && <span className="pt-sum-inactive">+{customers.filter(isInactive).length} inactive</span>}
            </p>
            <p className={`pt-sum-sub${overLimit + onHold > 0 ? ' pt-sum-warn' : ''}`}>{overLimit + onHold > 0 ? [overLimit ? `${overLimit} over limit` : '', onHold ? `${onHold} on hold` : ''].filter(Boolean).join(' · ') : 'Click to show customers'}</p>
          </div>
        </div>
        <div className={`pt-sum-card pt-sum-green${typeFilter === 'Supplier' ? ' pt-sum-active' : ''}`} onClick={() => setTypeFilter(typeFilter === 'Supplier' ? '' : 'Supplier')}>
          <div className="pt-sum-icon"><ShoppingCart size={18} /></div>
          <div>
            <p className="pt-sum-label">Suppliers</p>
            <p className="pt-sum-val">
              {suppliers.filter(p => !isInactive(p)).length}
              {suppliers.some(isInactive) && <span className="pt-sum-inactive">+{suppliers.filter(isInactive).length} inactive</span>}
            </p>
            <p className="pt-sum-sub">{suppliers.filter(p => p.msme_number).length} MSME</p>
          </div>
        </div>
        <div className={`pt-sum-card pt-sum-purple${balanceFilter === 'receivable' ? ' pt-sum-active' : ''}`} onClick={() => setBalanceFilter(balanceFilter === 'receivable' ? '' : 'receivable')}>
          <div className="pt-sum-icon"><TrendingUp size={18} /></div>
          <div>
            <p className="pt-sum-label">Receivable</p>
            <p className="pt-sum-val">{fmt(totalAR)}</p>
            <p className={`pt-sum-sub${overdueAR > 0 ? ' pt-sum-warn' : ''}`}>{overdueAR > 0 ? `${fmt(overdueAR)} overdue` : 'Nothing overdue'}</p>
          </div>
        </div>
        <div className={`pt-sum-card pt-sum-red${balanceFilter === 'payable' ? ' pt-sum-active' : ''}`} onClick={() => setBalanceFilter(balanceFilter === 'payable' ? '' : 'payable')}>
          <div className="pt-sum-icon"><TrendingDown size={18} /></div>
          <div>
            <p className="pt-sum-label">Payable</p>
            <p className="pt-sum-val">{fmt(totalAP)}</p>
            <p className={`pt-sum-sub${overdueAP > 0 ? ' pt-sum-warn' : ''}`}>{overdueAP > 0 ? `${fmt(overdueAP)} overdue` : 'Approved bills, nothing overdue'}</p>
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="pt-filters">
        <div className="pt-search">
          <Search size={14} />
          <input placeholder="Search name, code, GSTIN, PAN, e-mail, phone, city…" value={search} onChange={e => setSearch(e.target.value)} />
          {search && <button className="pt-clear" onClick={() => setSearch('')}><X size={12} /></button>}
        </div>
        <div className="pt-filter-tabs">
          {[
            { value: '', label: 'All', count: scoped.length },
            { value: 'Customer', label: 'Customers', count: scoped.filter(isCustomerSide).length },
            { value: 'Supplier', label: 'Suppliers', count: scoped.filter(isSupplierSide).length },
            { value: 'Both', label: 'Both', count: scoped.filter(p => p.party_type === 'Both').length },
          ].map(t => (
            <button key={t.value} className={`pt-filter-tab${typeFilter === t.value ? ' active' : ''}`} onClick={() => setTypeFilter(t.value)}>
              {t.label}<span className="pt-filter-count">{t.count}</span>
            </button>
          ))}
        </div>
        <div className="pt-status-filter">
          <span className="pt-filter-label">Status</span>
          <div className="pt-filter-tabs">
            {[
              { value: 'active', label: 'Active', count: parties.length - inactiveCount },
              { value: 'inactive', label: 'Inactive', count: inactiveCount },
              { value: 'all', label: 'All', count: parties.length },
            ].map(s => (
              <button key={s.value} className={`pt-filter-tab${statusFilter === s.value ? ' active' : ''}`} onClick={() => setStatusFilter(s.value)}>
                {s.label}<span className="pt-filter-count">{s.count}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="pt-filters pt-filters-2">
        <select className="pt-select" value={balanceFilter} onChange={e => setBalanceFilter(e.target.value)} aria-label="Balance">
          {BALANCE_FILTERS.map(b => <option key={b.value} value={b.value}>{b.label}</option>)}
        </select>
        <select className="pt-select" value={stateFilter} onChange={e => setStateFilter(e.target.value)} aria-label="State">
          <option value="">All states</option>
          {stateOptions.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <select className="pt-select" value={industryFilter} onChange={e => setIndustryFilter(e.target.value)} aria-label="Industry">
          <option value="">All industries</option>
          {industryOptions.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <select className="pt-select" value={sortBy} onChange={e => setSortBy(e.target.value)} aria-label="Sort">
          {SORTS.map(s => <option key={s.value} value={s.value}>Sort: {s.label}</option>)}
        </select>
        <span className="pt-result-count">{filtered.length} of {parties.length}</span>
        {(extraFilters || statusFilter !== 'active') && <button className="pt-btn-sm-outline" onClick={clearFilters}><X size={12} /> Clear filters</button>}
        <button className="pt-btn-sm-outline" onClick={load} title="Reload"><RefreshCw size={12} /> Refresh</button>
      </div>

      {/* Table */}
      <div className="pt-table-wrap">
        {loading ? (
          <div className="pt-loading"><div className="pt-spinner" /><p>Loading customers and suppliers…</p></div>
        ) : loadError ? (
          <div className="pt-empty">
            <AlertCircle size={40} color="#ef4444" />
            <p style={{ fontWeight: 600 }}>{loadError}</p>
            <button className="pt-btn-outline" onClick={load}><RefreshCw size={13} /> Try again</button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="pt-empty">
            <Users size={48} color="#d1d5db" />
            {parties.length === 0 ? (
              <>
                <p style={{ fontWeight: 600 }}>No customers or suppliers yet</p>
                <p style={{ fontSize: 13 }}>Add your first party to start raising invoices and recording bills.</p>
                {!readOnly && <button className="pt-btn-primary" onClick={openCreate}><Plus size={14} /> Add Party</button>}
              </>
            ) : scoped.length === 0 ? (
              <>
                <p style={{ fontWeight: 500 }}>{statusFilter === 'inactive' ? 'No deactivated parties' : `Every party here is deactivated (${inactiveCount})`}</p>
                <button className="pt-btn-outline" onClick={() => setStatusFilter(statusFilter === 'inactive' ? 'active' : 'inactive')}>
                  {statusFilter === 'inactive' ? 'Show active parties' : 'Show inactive parties'}
                </button>
              </>
            ) : (
              <>
                <p style={{ fontWeight: 500 }}>No parties match these filters</p>
                <button className="pt-btn-outline" onClick={clearFilters}>Clear filters</button>
              </>
            )}
          </div>
        ) : (
          <table className="pt-table">
            <thead>
              <tr>
                <th>Code</th><th>Name</th><th>Type</th><th>Contact</th><th>GSTIN</th><th>State</th><th>Terms</th>
                <th className="pt-th-r">Receivable</th><th className="pt-th-r">Payable</th>
                <th>Credit use</th><th>Status</th><th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(party => (
                <tr key={party.id} {...rowOpen(() => openView(party), undefined, `pt-tr${isInactive(party) && statusFilter !== 'inactive' ? ' pt-tr-inactive' : ''}`)}>
                  <td><span className="pt-code">{party.party_code}</span></td>
                  <td>
                    <div className="pt-name-cell">
                      <Avatar party={party} />
                      <div>
                        <span className="pt-name">{party.name}</span>
                        {party.contact_person && <span className="pt-contact-sub">{party.contact_person}{party.designation ? ` · ${party.designation}` : ''}</span>}
                      </div>
                    </div>
                  </td>
                  <td><TypeBadge type={party.party_type} /></td>
                  <td>
                    <div className="pt-contact-cell">
                      {party.email && <span><Mail size={11} />{party.email}</span>}
                      {(party.phone || party.mobile) && <span><Phone size={11} />{party.phone || party.mobile}</span>}
                      {!party.email && !party.phone && !party.mobile && <span className="pt-muted">—</span>}
                    </div>
                  </td>
                  <td><span className="pt-gstin">{party.gstin || <span className="pt-muted">—</span>}</span></td>
                  <td className="pt-small">{party.state || <span className="pt-muted">—</span>}</td>
                  <td><span className="pt-terms">{termsLabel(party.payment_terms)}</span></td>
                  <td className="pt-td-r">
                    {isCustomerSide(party) ? (
                      <>
                        <span className={`pt-outstanding${party.receivable > 0 ? ' pt-out-pos' : ''}`}>{fmtFull(party.receivable)}</span>
                        {party.receivable_overdue > 0 && <span className="pt-overdue-sub">{fmt(party.receivable_overdue)} overdue</span>}
                      </>
                    ) : <span className="pt-muted">—</span>}
                  </td>
                  <td className="pt-td-r">
                    {isSupplierSide(party) ? (
                      <>
                        <span className={`pt-outstanding${party.payable > 0 ? ' pt-out-neg' : ''}`}>{fmtFull(party.payable)}</span>
                        {party.payable_overdue > 0 && <span className="pt-overdue-sub">{fmt(party.payable_overdue)} overdue</span>}
                      </>
                    ) : <span className="pt-muted">—</span>}
                  </td>
                  <td>
                    {isCustomerSide(party) && party.credit_limit != null
                      ? <CreditBar pct={party.credit_used_pct || 0} />
                      : <span className="pt-no-limit">{isCustomerSide(party) ? 'No limit' : '—'}</span>}
                    {party.credit_hold && <span className="pt-hold-badge" title={party.credit_hold_reason || ''}>ON HOLD</span>}
                  </td>
                  <td><span className={`pt-status ${isInactive(party) ? 'inactive' : 'active'}`}>{isInactive(party) ? 'Inactive' : 'Active'}</span></td>
                  <td>
                    <div className="pt-actions">
                      <button className="pt-action-btn" title="Open" onClick={() => openView(party)}><Eye size={13} /></button>
                      {!readOnly && (
                        <>
                          <button className="pt-action-btn" title="Edit" onClick={() => openEdit(party)}><Edit2 size={13} /></button>
                          <button className="pt-action-btn" title={isInactive(party) ? 'Activate' : 'Deactivate'} onClick={() => toggleStatus(party)}>
                            {isInactive(party) ? <ToggleLeft size={15} color="#9ca3af" /> : <ToggleRight size={15} color="#10b981" />}
                          </button>
                          {!party.in_use && (
                            <button className="pt-action-btn pt-action-danger" title="Delete (nothing uses this party yet)" onClick={() => setDeleteTarget(party)}><Trash2 size={13} /></button>
                          )}
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="pt-tfoot">
                <td colSpan={7}><strong>{filtered.length} parties shown</strong></td>
                <td className="pt-td-r"><strong>{fmtFull(sum(filtered.filter(isCustomerSide), 'receivable'))}</strong></td>
                <td className="pt-td-r"><strong>{fmtFull(sum(filtered.filter(isSupplierSide), 'payable'))}</strong></td>
                <td colSpan={3} />
              </tr>
            </tfoot>
          </table>
        )}
      </div>

      {viewParty && !formOpen && (
        <PartyView
          party={viewParty}
          tab={viewTab}
          setTab={setViewTab}
          readOnly={readOnly}
          onClose={() => setViewId(null)}
          onEdit={() => openEdit(viewParty)}
          onToggle={() => toggleStatus(viewParty)}
          onDelete={() => setDeleteTarget(viewParty)}
          onSaved={replaceParty}
          navigate={navigate}
          showToast={showToast}
        />
      )}

      {importOpen && (
        <ImportDialog
          onClose={() => setImportOpen(false)}
          onImported={() => { load(); }}
          showToast={showToast}
        />
      )}

      {/* ── Add / Edit dialog ─────────────────────────────────────────────── */}
      {formOpen && (
        <div className="pt-drawer-overlay" onClick={closeForm}>
          <div className="pt-drawer pt-drawer-wide" onClick={e => e.stopPropagation()}>
            <div className="pt-drawer-hd">
              <div>
                <h3>{editing ? `Edit — ${editing.name}` : 'Add Party'}</h3>
                <p className="pt-drawer-sub">{editing ? `${editing.party_code} · changes are saved field by field` : 'A customer, a supplier, or both'}</p>
              </div>
              <button className="pt-icon-btn" onClick={closeForm}><X size={18} /></button>
            </div>

            <div className="pt-drawer-body">
              <Field label="Party Type *" error={fieldErrors.party_type}>
                <div className="pt-type-btns">
                  {['Customer', 'Supplier', 'Both'].map(t => (
                    <button key={t} type="button" className={`pt-type-btn${form.party_type === t ? ' active' : ''} pt-type-${t.toLowerCase()}`} onClick={() => set('party_type', t)}>
                      {t === 'Customer' ? <Users size={13} /> : t === 'Supplier' ? <ShoppingCart size={13} /> : <ArrowUpRight size={13} />}{t}
                    </button>
                  ))}
                </div>
              </Field>

              {dupWarning && (
                <div className={`pt-dup-warn${dupWarning.on === 'gstin' ? ' pt-dup-hard' : ''}`}>
                  <AlertTriangle size={14} />
                  <span>
                    {dupWarning.on === 'gstin' ? 'This GSTIN already belongs to ' : 'A party with this name already exists: '}
                    <strong>{dupWarning.party.name}</strong> ({dupWarning.party.party_code}, {dupWarning.party.party_type}{dupWarning.party.is_active === false ? ', inactive' : ''}).
                    {dupWarning.party.party_type !== 'Both' && dupWarning.party.party_type !== form.party_type && ' If it is the same organisation, edit it and make it "Both" instead of adding a second one.'}
                  </span>
                  <button className="pt-btn-sm-outline" type="button" onClick={() => { const id = dupWarning.party.id; closeForm(); setViewId(id); setViewTab('overview'); }}>Open it</button>
                </div>
              )}

              <div className="pt-section-label">Basic Information</div>
              <div className="pt-form-row-3">
                <Field label="Party Name *" error={fieldErrors.name} span>
                  <input value={form.name} onChange={e => set('name', e.target.value)} placeholder="Full legal name…" autoFocus />
                </Field>
                <Field label="Industry" error={fieldErrors.industry}>
                  <VocabSelect vocab="industries" value={form.industry} placeholder="Select…" onChange={v => set('industry', v)} />
                </Field>
              </div>
              <div className="pt-form-row-3">
                <Field label="Contact Person">
                  <input value={form.contact_person} onChange={e => set('contact_person', e.target.value)} placeholder="Name…" />
                </Field>
                <Field label="Designation">
                  <select value={form.designation} onChange={e => set('designation', e.target.value)}>
                    <option value="">-- Select --</option>
                    {form.designation && !DESIGNATIONS.includes(form.designation) && <option value={form.designation}>{form.designation}</option>}
                    {DESIGNATIONS.map(d => <option key={d} value={d}>{d}</option>)}
                  </select>
                </Field>
                <Field label="Website">
                  <input value={form.website} onChange={e => set('website', e.target.value)} placeholder="https://…" />
                </Field>
              </div>

              <div className="pt-section-label">Contact Details</div>
              <div className="pt-form-row-3">
                <Field label="Email" error={fieldErrors.email}>
                  <input type="email" value={form.email} onChange={e => set('email', e.target.value)} placeholder="accounts@company.com" />
                </Field>
                <Field label="Phone"><input value={form.phone} onChange={e => set('phone', e.target.value)} placeholder="+91 XXXXX XXXXX" /></Field>
                <Field label="Mobile"><input value={form.mobile} onChange={e => set('mobile', e.target.value)} placeholder="+91 XXXXX XXXXX" /></Field>
              </div>
              <div className="pt-form-row-3">
                <Field label="Address" span><input value={form.address} onChange={e => set('address', e.target.value)} placeholder="Street address…" /></Field>
                <Field label="City"><input value={form.city} onChange={e => set('city', e.target.value)} placeholder="City…" /></Field>
              </div>
              <div className="pt-form-row-3">
                <Field label="State" error={fieldErrors.state}>
                  <select value={form.state} onChange={e => set('state', e.target.value)}>
                    <option value="">-- Select State --</option>
                    {form.state && !INDIAN_STATES.includes(form.state) && <option value={form.state}>{form.state}</option>}
                    {INDIAN_STATES.map(s => <option key={s} value={s}>{s}</option>)}
                  </select>
                </Field>
                <Field label="PIN Code" error={fieldErrors.pincode}>
                  <input value={form.pincode} onChange={e => set('pincode', e.target.value.replace(/\s/g, ''))} placeholder="560001" maxLength={10} />
                </Field>
                <Field label="Country">
                  <select value={form.country || 'India'} onChange={e => set('country', e.target.value)}>
                    {form.country && !COUNTRIES.includes(form.country) && <option value={form.country}>{form.country}</option>}
                    {COUNTRIES.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </Field>
              </div>

              <div className="pt-section-label">Tax & Compliance</div>
              <div className="pt-form-row-3">
                <Field label="GSTIN" error={fieldErrors.gstin} hint={form.gstin && !fieldErrors.gstin && form.gstin.length === 15 ? `✓ Valid — ${gstinToState(form.gstin) || ''}` : 'State and PAN fill in from it'}>
                  <input value={form.gstin} onChange={e => handleGstin(e.target.value)} placeholder="29AABCA1234C1Z5" maxLength={15} />
                </Field>
                <Field label="PAN" error={fieldErrors.pan}>
                  <input value={form.pan} onChange={e => set('pan', e.target.value.toUpperCase())} placeholder="AABCA1234C" maxLength={10} />
                </Field>
                <Field label={<>MSME / Udyam No. <span className="pt-opt">(optional)</span></>} hint={isSupplierSide(form) ? 'MSME suppliers must be paid within 45 days' : undefined}>
                  <input value={form.msme_number} onChange={e => set('msme_number', e.target.value.toUpperCase())} placeholder="UDYAM-XX-00-0000000" />
                </Field>
              </div>

              <div className="pt-section-label">Financial Terms</div>
              <div className="pt-form-row-3">
                <Field label="Payment Terms" error={fieldErrors.payment_terms}>
                  {customTerms ? (
                    <div className="pt-inline">
                      <input type="number" min="0" max="365" value={form.payment_terms} onChange={e => set('payment_terms', e.target.value === '' ? '' : parseInt(e.target.value, 10))} />
                      <span className="pt-small">days</span>
                      <button type="button" className="pt-link-btn" onClick={() => { setCustomTerms(false); set('payment_terms', 30); }}>presets</button>
                    </div>
                  ) : (
                    <select value={form.payment_terms} onChange={e => { if (e.target.value === 'custom') { setCustomTerms(true); return; } set('payment_terms', parseInt(e.target.value, 10)); }}>
                      {PAYMENT_TERMS.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                      <option value="custom">Custom days…</option>
                    </select>
                  )}
                </Field>
                {isCustomerSide(form) && (
                  <Field label="Credit Limit (₹)" error={fieldErrors.credit_limit} hint="Blank = no limit · 0 = cash only. The same limit Sales → Credit Control shows; orders and invoices above it are refused.">
                    <input type="number" min="0" value={form.credit_limit ?? ''} placeholder="No limit" onChange={e => set('credit_limit', e.target.value === '' ? '' : parseFloat(e.target.value))} />
                  </Field>
                )}
                <Field label="Currency">
                  <select value={form.currency || 'INR'} onChange={e => set('currency', e.target.value)}>
                    {form.currency && !CURRENCIES.some(([c]) => c === form.currency) && <option value={form.currency}>{form.currency}</option>}
                    {CURRENCIES.map(([c, l]) => <option key={c} value={c}>{l}</option>)}
                  </select>
                </Field>
              </div>

              <div className="pt-section-label">Bank Details <span className="pt-opt">(optional — used for supplier payments)</span></div>
              <div className="pt-form-row-3">
                <Field label="Bank Name"><input value={form.bank_name} onChange={e => set('bank_name', e.target.value)} placeholder="Bank name…" /></Field>
                <Field label="Account Number"><input value={form.bank_account} onChange={e => set('bank_account', e.target.value.replace(/\s/g, ''))} placeholder="Account number…" /></Field>
                <Field label="IFSC Code" error={fieldErrors.ifsc}><input value={form.ifsc} onChange={e => set('ifsc', e.target.value.toUpperCase())} placeholder="HDFC0001234" maxLength={11} /></Field>
              </div>

              <div className="pt-form-row-2">
                <Field label="Internal Notes">
                  <textarea rows={3} value={form.notes} onChange={e => set('notes', e.target.value)} placeholder="Any internal notes…" />
                </Field>
                <Field label="Status">
                  <div className="pt-toggle-wrap">
                    <button type="button" className={`pt-toggle ${form.is_active ? 'on' : 'off'}`} onClick={() => set('is_active', !form.is_active)}>
                      <span className="pt-toggle-thumb" />
                    </button>
                    <span className={form.is_active ? 'pt-active-lbl' : 'pt-inactive-lbl'}>{form.is_active ? 'Active' : 'Inactive'}</span>
                  </div>
                </Field>
              </div>
            </div>

            {confirmDup && (
              <div className="pt-confirm-bar">
                <AlertTriangle size={14} />
                <span>{confirmDup.error} Save a second party with this name anyway?</span>
                <button className="pt-btn-outline" onClick={() => setConfirmDup(null)}>No</button>
                <button className="pt-btn-primary" onClick={() => { setConfirmDup(null); handleSubmit(true); }}>Save anyway</button>
              </div>
            )}

            <div className="pt-drawer-footer">
              <button className="pt-btn-outline" onClick={closeForm}>Cancel</button>
              <button className="pt-btn-primary" onClick={() => handleSubmit(false)} disabled={submitting || dupWarning?.on === 'gstin'}>
                {submitting ? 'Saving…' : editing ? 'Save Changes' : 'Create Party'}
              </button>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}

/* ═════════════════════════════ party view ═════════════════════════════ */

function PartyView({ party, tab, setTab, readOnly, onClose, onEdit, onToggle, onDelete, onSaved, navigate, showToast }) {
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const cust = isCustomerSide(party);
  const supp = isSupplierSide(party);
  const go = (path) => { onClose(); navigate(path); };

  return (
    <div className="pt-drawer-overlay" onClick={onClose}>
      <div className="pt-drawer pt-drawer-xwide" onClick={e => e.stopPropagation()}>
        <div className="pt-drawer-hd">
          <div className="pt-drawer-hd-left">
            <Avatar party={party} big />
            <div>
              <div className="pt-view-name">{party.name}</div>
              <div className="pt-view-meta">
                <span className="pt-code">{party.party_code}</span>
                <TypeBadge type={party.party_type} />
                <span className={`pt-status ${isInactive(party) ? 'inactive' : 'active'}`}>{isInactive(party) ? 'Inactive' : 'Active'}</span>
                {party.msme_number && <span className="pt-msme">MSME</span>}
              </div>
            </div>
          </div>
          <div className="pt-drawer-hd-right">
            {cust && (
              <button className="pt-btn-outline" onClick={() => go(`/Customer360?party_id=${party.id}`)} title="CRM view of this customer">
                <LayoutDashboard size={13} /> Customer 360°
              </button>
            )}
            {supp && party.vendor_id && (
              <button className="pt-btn-outline" onClick={() => go(`/Vendor360?vendor=${party.vendor_id}`)} title="Procurement view of this supplier">
                <Truck size={13} /> Vendor 360°
              </button>
            )}
            {!readOnly && <button className="pt-btn-outline" onClick={onEdit}><Edit2 size={13} /> Edit</button>}
            <button className="pt-icon-btn" onClick={onClose} aria-label="Close"><X size={18} /></button>
          </div>
        </div>

        <div className="pt-view-fin-strip">
          {cust && (
            <>
              <div className="pt-fin-item"><span>Invoiced</span><strong>{fmtFull(party.total_invoiced)}</strong></div>
              <div className="pt-fin-item"><span>Received</span><strong className="green">{fmtFull(party.total_received)}</strong></div>
              <div className="pt-fin-item pt-fin-outstanding"><span>Receivable</span>
                <strong className={party.receivable > 0 ? 'amber' : ''}>{fmtFull(party.receivable)}</strong>
                {party.receivable_overdue > 0 && <em className="pt-overdue-sub">{fmtFull(party.receivable_overdue)} overdue</em>}
              </div>
            </>
          )}
          {supp && (
            <>
              <div className="pt-fin-item"><span>Billed</span><strong>{fmtFull(party.total_billed)}</strong></div>
              <div className="pt-fin-item"><span>Paid out</span><strong className="green">{fmtFull(party.total_paid_out)}</strong></div>
              <div className="pt-fin-item pt-fin-outstanding"><span>Payable</span>
                <strong className={party.payable > 0 ? 'red' : ''}>{fmtFull(party.payable)}</strong>
                {party.payable_overdue > 0 && <em className="pt-overdue-sub">{fmtFull(party.payable_overdue)} overdue</em>}
              </div>
            </>
          )}
          {cust && party.credit_limit != null && (
            <div className="pt-fin-item"><span>Credit limit</span><strong>{party.credit_limit === 0 ? 'Cash only' : fmtFull(party.credit_limit)}</strong><em className="pt-small">{party.credit_used_pct}% used incl. {fmt(party.open_orders)} open orders</em></div>
          )}
        </div>

        <div className="pt-view-tabs">
          {[['overview', 'Overview'], ['ledger', 'Ledger'], ['ageing', 'Ageing'], ['documents', 'Documents']].map(([k, l]) => (
            <button key={k} className={`pt-view-tab${tab === k ? ' active' : ''}`} onClick={() => setTab(k)}>{l}</button>
          ))}
        </div>

        <div className="pt-drawer-body">
          {tab === 'overview' && <Overview party={party} go={go} setTab={setTab} readOnly={readOnly} onToggle={onToggle} onDelete={onDelete} onSaved={onSaved} showToast={showToast} />}
          {tab === 'ledger' && <Ledger party={party} />}
          {tab === 'ageing' && <Ageing party={party} />}
          {tab === 'documents' && <Documents party={party} readOnly={readOnly} showToast={showToast} />}
        </div>
      </div>
    </div>
  );
}

const Info = ({ icon: Icon, label, value, mono }) => (value || value === 0 ? (
  <div className="pt-view-field"><Icon size={13} /><div><span>{label}</span><strong className={mono ? 'pt-gstin-display' : ''}>{value}</strong></div></div>
) : null);

function Overview({ party, go, setTab, readOnly, onToggle, onDelete, onSaved, showToast }) {
  const cust = isCustomerSide(party);
  const supp = isSupplierSide(party);
  const [holdReason, setHoldReason] = useState(null);   // null = closed; string = typing a reason
  const [holdBusy, setHoldBusy] = useState(false);
  const saveHold = async (on) => {
    if (on && !String(holdReason || '').trim()) { showToast('Give a reason for the hold', 'error'); return; }
    setHoldBusy(true);
    try {
      const saved = await setPartyCredit(party.id, on ? { credit_hold: true, credit_hold_reason: holdReason.trim() } : { credit_hold: false });
      onSaved(saved); setHoldReason(null);
      showToast(on ? `${party.name} is on credit hold — new orders are blocked` : `Credit hold released for ${party.name}`);
    } catch (err) { showToast(errMsg(err, 'Could not change the hold'), 'error'); }
    finally { setHoldBusy(false); }
  };
  const addr = [party.address, party.city, party.state, party.pincode, party.country && party.country !== 'India' ? party.country : null].filter(Boolean).join(', ');
  return (
    <div className="pt-view-overview">
      {cust && party.credit_hold && (
        <div className="pt-dup-warn pt-dup-hard">
          <AlertTriangle size={14} />
          <span><strong>On credit hold</strong>{party.credit_hold_reason ? ` — ${party.credit_hold_reason}` : ''}{party.credit_hold_at ? ` (since ${fmtDate(party.credit_hold_at)})` : ''}. New sales orders are blocked; invoices for goods already supplied still go through.</span>
          {!readOnly && <button className="pt-btn-sm-outline" disabled={holdBusy} onClick={() => saveHold(false)}>Release hold</button>}
        </div>
      )}
      {holdReason !== null && (
        <div className="pt-dup-warn">
          <AlertTriangle size={14} />
          <span className="pt-inline" style={{ flex: 1 }}>
            Reason for the hold
            <input style={{ flex: 1, minWidth: 200, padding: '6px 8px', border: '1px solid #e5e7eb', borderRadius: 6 }} value={holdReason} autoFocus
              onChange={e => setHoldReason(e.target.value)} placeholder="e.g. Cheque bounced, 90+ days overdue…" />
          </span>
          <button className="pt-btn-sm-outline" onClick={() => setHoldReason(null)}>Cancel</button>
          <button className="pt-btn-primary" disabled={holdBusy} onClick={() => saveHold(true)}>Put on hold</button>
        </div>
      )}
      <div className="pt-view-grid">
        <div className="pt-view-section">
          <h4>Contact</h4>
          <Info icon={Users} label="Contact person" value={party.contact_person ? `${party.contact_person}${party.designation ? ` (${party.designation})` : ''}` : null} />
          <Info icon={Mail} label="Email" value={party.email} />
          <Info icon={Phone} label="Phone" value={[party.phone, party.mobile].filter(Boolean).join(' · ')} />
          <Info icon={Globe} label="Website" value={party.website} />
          <Info icon={MapPin} label="Address" value={addr} />
          {!party.contact_person && !party.email && !party.phone && !party.mobile && !addr && <p className="pt-muted pt-small">No contact details yet.</p>}
        </div>
        <div className="pt-view-section">
          <h4>Tax & Compliance</h4>
          <Info icon={Building2} label="GSTIN" value={party.gstin || '—'} mono />
          <Info icon={FileText} label="PAN" value={party.pan || '—'} mono />
          <Info icon={FileText} label="MSME / Udyam" value={party.msme_number} />
          <Info icon={Building2} label="Industry" value={party.industry} />
        </div>
        <div className="pt-view-section">
          <h4>Financial Terms</h4>
          <Info icon={Calendar} label="Payment terms" value={termsLabel(party.payment_terms)} />
          <Info icon={IndianRupee} label="Currency" value={party.currency || 'INR'} />
          {cust && <Info icon={CreditCard} label="Credit limit" value={party.credit_limit == null ? 'No limit' : party.credit_limit === 0 ? 'Cash only (₹0)' : fmtFull(party.credit_limit)} />}
          {cust && party.credit_limit != null && <Info icon={CreditCard} label="Credit used" value={`${fmtFull(party.credit_exposure)} (${fmtFull(party.receivable)} invoices + ${fmtFull(party.open_orders)} open orders)`} />}
          <Info icon={Calendar} label="Last activity" value={party.last_activity ? fmtDate(party.last_activity) : 'None yet'} />
        </div>
        <div className="pt-view-section">
          <h4>Bank Details</h4>
          {party.bank_name || party.bank_account || party.ifsc ? (
            <>
              <Info icon={Building2} label="Bank" value={party.bank_name} />
              <Info icon={CreditCard} label="Account #" value={party.bank_account} mono />
              <Info icon={FileText} label="IFSC" value={party.ifsc} mono />
            </>
          ) : <p className="pt-muted pt-small">{supp ? 'No bank details — add them before paying this supplier.' : 'None recorded.'}</p>}
        </div>
        {party.notes && (
          <div className="pt-view-section pt-view-notes"><h4>Notes</h4><p className="pt-small">{party.notes}</p></div>
        )}
      </div>
      <div className="pt-view-quick-actions">
        {cust && <button className="pt-quick-action" onClick={() => go('/ReceivablesPage?tab=invoices')}><FileText size={14} /> Create Invoice</button>}
        {cust && <button className="pt-quick-action" onClick={() => go('/ReceivablesPage?tab=outstanding')}><IndianRupee size={14} /> Record Receipt</button>}
        {supp && <button className="pt-quick-action" onClick={() => go('/PayablesPage?tab=bills')}><FileText size={14} /> Record Bill</button>}
        {supp && <button className="pt-quick-action" onClick={() => go('/PayablesPage?tab=bills')}><IndianRupee size={14} /> Pay a Bill</button>}
        <button className="pt-quick-action" onClick={() => setTab('ledger')}><TrendingUp size={14} /> View Ledger</button>
        {!readOnly && (
          <button className="pt-quick-action" onClick={onToggle}>
            {isInactive(party) ? <ToggleLeft size={14} /> : <ToggleRight size={14} />} {isInactive(party) ? 'Activate' : 'Deactivate'}
          </button>
        )}
        {!readOnly && cust && !party.credit_hold && holdReason === null && (
          <button className="pt-quick-action pt-quick-danger" onClick={() => setHoldReason('')}><AlertTriangle size={14} /> Put on credit hold</button>
        )}
        {!readOnly && !party.in_use && <button className="pt-quick-action pt-quick-danger" onClick={onDelete}><Trash2 size={14} /> Delete</button>}
      </div>
    </div>
  );
}

function Ledger({ party }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const run = useCallback(async (f, t) => {
    setLoading(true); setError('');
    try { setData(await getPartyLedger(party.id, { from: f || undefined, to: t || undefined })); }
    catch (err) { setError(errMsg(err, 'Could not load the ledger')); }
    finally { setLoading(false); }
  }, [party.id]);
  useEffect(() => { run('', ''); }, [run]);

  const exportCsv = () => {
    if (!data) return;
    const rows = [['Date', 'Type', 'Reference', 'Debit', 'Credit', 'Balance', 'Status']];
    if (data.period.from) rows.push([data.period.from, 'Opening balance', '', '', '', data.opening, '']);
    for (const l of data.lines) rows.push([l.date, l.doc_type, l.reference, l.debit || '', l.credit || '', l.balance, l.status || '']);
    rows.push(['', 'Closing balance', '', data.totals.debit, data.totals.credit, data.closing, '']);
    downloadCsv(`ledger-${party.party_code}-${today()}.csv`, rows);
  };
  const print = () => {
    if (!data) return;
    const w = window.open('', '_blank');
    if (!w) return;
    const esc = (s) => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const lines = data.lines.map(l => `<tr><td>${fmtDate(l.date)}</td><td>${esc(l.doc_type)}</td><td>${esc(l.reference)}</td><td class=r>${l.debit ? fmtFull(l.debit) : ''}</td><td class=r>${l.credit ? fmtFull(l.credit) : ''}</td><td class=r>${drcr(l.balance)}</td></tr>`).join('');
    w.document.write(`<html><head><title>Statement — ${esc(party.name)}</title><style>body{font-family:Arial,sans-serif;font-size:12px;padding:24px}table{width:100%;border-collapse:collapse}td,th{border-bottom:1px solid #ddd;padding:6px;text-align:left}.r{text-align:right}h2{margin:0}</style></head><body>
      <h2>Statement of account — ${esc(party.name)}</h2><p>${esc(party.party_code)}${party.gstin ? ' · GSTIN ' + esc(party.gstin) : ''}<br>Period: ${data.period.from ? fmtDate(data.period.from) : 'Start'} to ${fmtDate(data.period.to)}</p>
      <table><thead><tr><th>Date</th><th>Type</th><th>Reference</th><th class=r>Debit</th><th class=r>Credit</th><th class=r>Balance</th></tr></thead><tbody>
      ${data.period.from ? `<tr><td colspan=5><b>Opening balance</b></td><td class=r><b>${drcr(data.opening)}</b></td></tr>` : ''}${lines}
      <tr><td colspan=3><b>Closing balance</b></td><td class=r><b>${fmtFull(data.totals.debit)}</b></td><td class=r><b>${fmtFull(data.totals.credit)}</b></td><td class=r><b>${drcr(data.closing)}</b></td></tr></tbody></table>
      <p style="color:#666">Dr = amount due to us · Cr = amount due to ${esc(party.name)}</p></body></html>`);
    w.document.close(); w.focus(); w.print();
  };

  return (
    <div className="pt-view-transactions">
      <div className="pt-txn-header">
        <div className="pt-inline">
          <label className="pt-small">From <input type="date" value={from} max={to || undefined} onChange={e => setFrom(e.target.value)} /></label>
          <label className="pt-small">To <input type="date" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} /></label>
          <button className="pt-btn-sm-outline" onClick={() => run(from, to)}>Apply</button>
          {(from || to) && <button className="pt-btn-sm-outline" onClick={() => { setFrom(''); setTo(''); run('', ''); }}>All dates</button>}
        </div>
        <div className="pt-inline">
          <button className="pt-btn-sm-outline" onClick={exportCsv} disabled={!data}><Download size={12} /> CSV</button>
          <button className="pt-btn-sm-outline" onClick={print} disabled={!data}><Printer size={12} /> Print statement</button>
        </div>
      </div>
      {loading ? <div className="pt-loading"><div className="pt-spinner" /></div>
        : error ? <div className="pt-empty-small"><AlertCircle size={28} color="#ef4444" /><p>{error}</p></div>
        : !data.lines.length && !data.opening ? (
          <div className="pt-empty-small"><FileText size={28} color="#d1d5db" /><p>No invoices, receipts, bills or payments {data.period.from || data.period.to ? 'in this period' : 'yet'}</p></div>
        ) : (
          <>
            <table className="pt-txn-table">
              <thead><tr><th>Date</th><th>Type</th><th>Reference</th><th className="pt-th-r">Debit</th><th className="pt-th-r">Credit</th><th className="pt-th-r">Balance</th><th>Status</th></tr></thead>
              <tbody>
                {data.period.from && (
                  <tr className="pt-ledger-opening"><td>{fmtDate(data.period.from)}</td><td colSpan={4}>Opening balance</td><td className="pt-td-r">{drcr(data.opening)}</td><td /></tr>
                )}
                {data.lines.map((l, i) => (
                  <tr key={`${l.doc_type}-${l.doc_id}-${i}`}>
                    <td className="pt-td-date">{fmtDate(l.date)}</td>
                    <td><span className={`pt-txn-type pt-txn-${l.doc_type.toLowerCase().replace(/\s+/g, '-')}`}>{l.doc_type}</span></td>
                    <td><span className="pt-txn-ref">{l.reference || '—'}</span></td>
                    <td className="pt-td-r">{l.debit ? fmtFull(l.debit) : ''}</td>
                    <td className="pt-td-r">{l.credit ? fmtFull(l.credit) : ''}</td>
                    <td className="pt-td-r pt-td-bal">{drcr(l.balance)}</td>
                    <td className="pt-small">{l.status || ''}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={3}><strong>Closing balance</strong></td>
                  <td className="pt-td-r"><strong>{fmtFull(data.totals.debit)}</strong></td>
                  <td className="pt-td-r"><strong>{fmtFull(data.totals.credit)}</strong></td>
                  <td className="pt-td-r"><strong className={data.closing > 0 ? 'amber' : data.closing < 0 ? 'red' : ''}>{drcr(data.closing)}</strong></td>
                  <td />
                </tr>
              </tfoot>
            </table>
            <p className="pt-small pt-muted">Dr = {party.name} owes us · Cr = we owe {party.name}. Draft, pending and rejected bills and draft credit notes are not in the ledger.</p>
            {data.difference != null && Math.abs(data.difference) >= 1 && (
              <div className="pt-dup-warn">
                <AlertTriangle size={14} />
                <span>
                  The ledger closes at <strong>{drcr(data.closing)}</strong>, but open invoices and bills add up to <strong>{drcr(data.open_items)}</strong> (difference {fmtFull(Math.abs(data.difference))}).
                  Usually a receipt or advance not yet applied to an invoice, or an invoice marked paid without a receipt on file.
                </span>
              </div>
            )}
          </>
        )}
    </div>
  );
}

function Ageing({ party }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    getPartyAgeing(party.id).then(d => live && setData(d)).catch(err => live && setError(errMsg(err, 'Could not load ageing')));
    return () => { live = false; };
  }, [party.id]);
  if (error) return <div className="pt-empty-small"><AlertCircle size={28} color="#ef4444" /><p>{error}</p></div>;
  if (!data) return <div className="pt-loading"><div className="pt-spinner" /></div>;
  const side = (title, b, empty) => (
    <div className="pt-ageing-side">
      <h4>{title}</h4>
      {!b.total ? <div className="pt-empty-small"><CheckCircle size={24} color="#10b981" /><p>{empty}</p></div> : (
        <>
          <div className="pt-ageing-grid">
            {AGEING_BUCKETS.map(({ key, label, color }) => {
              const amt = b[key] || 0;
              const pct = Math.round((amt / b.total) * 100);
              return (
                <div key={key} className="pt-ageing-card" style={{ borderTop: `3px solid ${color}` }}>
                  <div className="pt-ageing-label">{label}</div>
                  <div className="pt-ageing-amt" style={{ color }}>{fmtFull(amt)}</div>
                  <div className="pt-ageing-bar-wrap"><div className="pt-ageing-bar" style={{ width: `${pct}%`, background: color }} /></div>
                  <div className="pt-ageing-pct">{pct}%</div>
                </div>
              );
            })}
          </div>
          <div className="pt-ageing-total"><strong>Total:</strong> <span className="amber">{fmtFull(b.total)}</span></div>
        </>
      )}
    </div>
  );
  return (
    <div className="pt-view-outstanding">
      {isCustomerSide(party) && side('Receivable — open invoices by days past due', data.receivable, 'Nothing outstanding from this customer')}
      {isSupplierSide(party) && side('Payable — approved bills by days past due', data.payable, 'Nothing owed to this supplier')}
      {isSupplierSide(party) && party.msme_number && data.payable.total > 0 && (
        <p className="pt-small pt-muted">MSME supplier: anything past 45 days from acceptance attracts interest under the MSMED Act and is disallowed under section 43B(h).</p>
      )}
    </div>
  );
}

function Documents({ party, readOnly, showToast }) {
  const [docs, setDocs] = useState(null);
  const [types, setTypes] = useState(['Other']);
  const [docType, setDocType] = useState('GST Certificate');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef(null);
  const load = useCallback(async () => {
    try {
      const d = await getPartyDocuments(party.id);
      setDocs(d.documents || []); if (d.doc_types) setTypes(d.doc_types);
    } catch (err) { setError(errMsg(err, 'Could not load documents')); }
  }, [party.id]);
  useEffect(() => { load(); }, [load]);

  const onFile = async (e) => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { showToast('Files can be 10 MB at most', 'error'); return; }
    setBusy(true);
    try { await uploadPartyDocument(party.id, file, docType); showToast(`${file.name} uploaded`); load(); }
    catch (err) { showToast(errMsg(err, 'Upload failed'), 'error'); }
    finally { setBusy(false); }
  };
  const open = async (d) => {
    try {
      const blob = await downloadPartyDocument(party.id, d.id);
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err) { showToast(errMsg(err, 'Could not open the file'), 'error'); }
  };
  const remove = async (d) => {
    if (!window.confirm(`Remove ${d.file_name}?`)) return;
    try { await deletePartyDocument(party.id, d.id); showToast('Document removed'); load(); }
    catch (err) { showToast(errMsg(err, 'Could not remove it'), 'error'); }
  };

  return (
    <div className="pt-view-documents">
      {!readOnly && (
        <div className="pt-inline pt-doc-upload">
          <select className="pt-select" value={docType} onChange={e => setDocType(e.target.value)}>
            {types.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
          <button className="pt-btn-primary" disabled={busy} onClick={() => fileRef.current?.click()}><Upload size={13} /> {busy ? 'Uploading…' : 'Upload'}</button>
          <span className="pt-small pt-muted">PDF, image, Word, Excel or CSV · 10 MB max</span>
          <input ref={fileRef} type="file" style={{ display: 'none' }} accept=".pdf,.png,.jpg,.jpeg,.webp,.doc,.docx,.xls,.xlsx,.csv" onChange={onFile} />
        </div>
      )}
      {error ? <div className="pt-empty-small"><AlertCircle size={28} color="#ef4444" /><p>{error}</p></div>
        : docs === null ? <div className="pt-loading"><div className="pt-spinner" /></div>
        : !docs.length ? <div className="pt-empty-small"><FileText size={28} color="#d1d5db" /><p>No documents yet — GST certificate, PAN, cancelled cheque, MSME certificate, agreements…</p></div>
        : (
          <table className="pt-txn-table">
            <thead><tr><th>Type</th><th>File</th><th>Size</th><th>Uploaded</th><th /></tr></thead>
            <tbody>
              {docs.map(d => (
                <tr key={d.id}>
                  <td><span className="pt-type-badge" style={{ background: '#f1f5f9', color: '#475569' }}>{d.doc_type}</span></td>
                  <td><button className="pt-link-btn" onClick={() => open(d)}>{d.file_name} <ExternalLink size={11} /></button></td>
                  <td className="pt-small">{fmtSize(d.file_size)}</td>
                  <td className="pt-small">{fmtDate(d.created_at)}{d.uploaded_by_name ? ` · ${d.uploaded_by_name}` : ''}</td>
                  <td>{!readOnly && <button className="pt-action-btn pt-action-danger" title="Remove" onClick={() => remove(d)}><Trash2 size={13} /></button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </div>
  );
}

/* ═════════════════════════════ import ═════════════════════════════ */

function ImportDialog({ onClose, onImported, showToast }) {
  const [rows, setRows] = useState([]);
  const [fileName, setFileName] = useState('');
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);

  const template = () => downloadCsv('parties-import-template.csv', [
    CSV_TEMPLATE_HEADERS,
    ['Acme Engineering Pvt Ltd', 'Customer', 'R. Kumar', 'Manager', 'accounts@acme.example', '+91 80 4000 0000', '', 'https://acme.example',
      '29AABCA1234C1Z5', 'AABCA1234C', '', 'Engineering', '123, MG Road', 'Bengaluru', 'Karnataka', '560001', 'India', '30', '100000', 'INR',
      'HDFC Bank', '12345678901', 'HDFC0001234', ''],
  ]);
  const onFile = (e) => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file) return;
    setFileName(file.name); setResult(null);
    const reader = new FileReader();
    reader.onload = (ev) => {
      const parsed = parseCSV(String(ev.target.result || ''));
      setRows(parsed);
      if (!parsed.length) showToast('No rows with a name were found in that file', 'error');
    };
    reader.readAsText(file);
  };
  const run = async () => {
    setBusy(true);
    try {
      const r = await importParties(rows);
      setResult(r);
      if (r.imported) { showToast(`${r.imported} parties imported`); onImported(); }
    } catch (err) { showToast(errMsg(err, 'Import failed'), 'error'); }
    finally { setBusy(false); }
  };
  const warn = (r) => {
    const t = (r.type || r.party_type || 'Customer').toLowerCase();
    if (!['customer', 'supplier', 'both'].includes(t)) return 'type must be Customer, Supplier or Both';
    if (r.gstin && !validateGSTIN(r.gstin.toUpperCase()).valid) return 'GSTIN looks invalid';
    return '';
  };

  return (
    <div className="pt-drawer-overlay" onClick={onClose}>
      <div className="pt-drawer pt-drawer-wide" onClick={e => e.stopPropagation()}>
        <div className="pt-drawer-hd">
          <div><h3>Import Customers & Suppliers</h3><p className="pt-drawer-sub">Each row is checked like Add Party — duplicates and invalid rows are reported, the rest import</p></div>
          <button className="pt-icon-btn" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="pt-drawer-body">
          <div className="pt-import-section">
            <h4>Step 1 — Download the template</h4>
            <p className="pt-import-hint">Required: <b>name</b>. <b>type</b> is Customer, Supplier or Both (default Customer). Codes are given automatically.</p>
            <button className="pt-btn-outline" onClick={template}><Download size={13} /> Download CSV template</button>
          </div>
          <div className="pt-import-section">
            <h4>Step 2 — Choose your CSV</h4>
            <div className="pt-upload-zone" onClick={() => fileRef.current?.click()}>
              <Upload size={24} color="#94a3b8" />
              <p>{fileName || 'Click to choose a CSV file'}</p>
              <span className="pt-upload-hint">Quoted values with commas (addresses) are fine</span>
            </div>
            <input ref={fileRef} type="file" accept=".csv,text/csv" style={{ display: 'none' }} onChange={onFile} />
          </div>
          {rows.length > 0 && !result && (
            <div className="pt-import-section">
              <h4>Step 3 — Check ({rows.length} rows)</h4>
              <div className="pt-preview-table-wrap">
                <table className="pt-table" style={{ fontSize: 12 }}>
                  <thead><tr><th>#</th><th>Name</th><th>Type</th><th>GSTIN</th><th>State</th><th>Check</th></tr></thead>
                  <tbody>
                    {rows.slice(0, 50).map((r, i) => (
                      <tr key={i}>
                        <td>{i + 1}</td><td>{r.name}</td><td>{r.type || r.party_type || 'Customer'}</td><td>{r.gstin}</td><td>{r.state}</td>
                        <td>{warn(r) ? <span className="pt-field-error">{warn(r)}</span> : <span className="pt-small" style={{ color: '#10b981' }}>OK</span>}</td>
                      </tr>
                    ))}
                    {rows.length > 50 && <tr><td colSpan={6} style={{ textAlign: 'center', color: '#64748b' }}>… and {rows.length - 50} more rows</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          {result && (
            <div className={`pt-import-result ${result.errors?.length ? 'has-errors' : 'success'}`}>
              <CheckCircle size={14} color="#10b981" />
              <strong>{result.imported} imported{result.errors?.length ? `, ${result.errors.length} not imported` : ''}</strong>
              {result.errors?.length > 0 && (
                <div className="pt-import-errors">
                  {result.errors.map((e, i) => <div key={i} className="pt-import-error">Row {e.row} ({e.name}): {e.error}</div>)}
                </div>
              )}
            </div>
          )}
        </div>
        <div className="pt-drawer-footer">
          <button className="pt-btn-outline" onClick={onClose}>{result ? 'Close' : 'Cancel'}</button>
          {!result && (
            <button className="pt-btn-primary" onClick={run} disabled={!rows.length || busy}>{busy ? 'Importing…' : `Import ${rows.length} rows`}</button>
          )}
        </div>
      </div>
    </div>
  );
}
