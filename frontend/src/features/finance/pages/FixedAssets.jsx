// frontend/src/features/finance/pages/FixedAssets.jsx
//
// Finance → Fixed Assets Register (rebuilt 1 Dec 26).
// One register (fixed_assets). Every figure on this page comes from the
// server: the depreciation schedule is the one the monthly posting uses
// (services/depreciation.js), and "Register vs ledger" compares the register
// with the general ledger balances.
import { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { Wrench, Download, ExternalLink } from 'lucide-react';
import {
  PieChart, Pie, Cell, Tooltip, Legend, ResponsiveContainer,
  BarChart, Bar, XAxis, YAxis, LineChart, Line, CartesianGrid,
} from 'recharts';
import api from '@/services/api/client';
import { useFY } from '@/context/FYContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import { DepartmentAssetsPanel, ItActBlocksPanel } from '../components/AssetReportsPanels';

/* ─── helpers ─────────────────────────────────────────────── */
function formatINR(n) {
  if (n === null || n === undefined || n === '' || isNaN(n)) return '₹0';
  const num = parseFloat(n);
  const abs = Math.abs(num);
  const sign = num < 0 ? '−' : '';
  if (abs >= 10000000) return `${sign}₹${(abs / 10000000).toFixed(2)} Cr`;
  if (abs >= 100000)   return `${sign}₹${(abs / 100000).toFixed(2)} L`;
  return `${sign}₹${Math.round(abs).toLocaleString('en-IN')}`;
}
const fullINR = (n) => `₹${(Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// 'YYYY-MM-DD' → '05 Mar 26' with no time-zone shift.
function fmtDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  return m ? `${m[3]} ${MONTHS[+m[2] - 1]} ${m[1].slice(2)}` : '—';
}
const fmtMonth = (k) => { const [y, m] = String(k).split('-'); return `${MONTHS[+m - 1]} ${y.slice(2)}`; };
function todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function daysFromToday(ymd) {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  const t = new Date(); t.setHours(0, 0, 0, 0);
  return Math.round((new Date(y, m - 1, d) - t) / 86400000);
}
const fyKey = (fy) => String(fy || '').replace(/^FY/, '');   // 'FY2026-27' → '2026-27'
const errText = (e, fallback) => e?.response?.data?.error || e?.response?.data?.message || fallback;

function downloadCsv(filename, header, rows) {
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csv = [header, ...rows].map(r => r.map(esc).join(',')).join('\n');
  const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

/* ─── constants ────────────────────────────────────────────── */
const EMPTY_FORM = {
  asset_code:'', name:'', category:'IT Equipment', location:'', department:'',
  purchase_date:'', purchase_cost:'', salvage_value:'0', depreciation_method:'SLM',
  wdv_rate:'', useful_life_years:'5', vendor:'', supplier_id:'', invoice_number:'',
  warranty_expiry:'', insurance_expiry:'', serial_number:'', barcode:'', notes:'',
  custodian_employee_id:'', cost_center_id:'', manufacturer:'', model:'', annual_benefit:'',
  status:'active', entry_mode:'payable', accumulated_depreciation:'',
};
const BASE_CATEGORIES = ['IT Equipment','Furniture','Vehicles','Electrical','Machinery','Plant & Machinery','Office Equipment','Security','Land & Building','Other'];
const ENTRY_MODES = [
  ['payable', 'Bought on credit', 'Dr asset · Cr Accounts Payable (2001) — raises an approved supplier bill in Payables'],
  ['bank',    'Paid from bank',   'Dr asset · Cr Cash & Bank (1001)'],
  ['opening', 'Already owned — opening balance', 'Dr asset · Cr depreciation charged so far + Opening Balance Equity (3005)'],
  ['none',    'Vendor bill already booked', 'No voucher — the bill in Payables already carries the cost'],
];
const STATUS_LABEL = { active: 'Active', 'under-maintenance': 'Under maintenance', disposed: 'Disposed', archived: 'Archived' };
const STATUS_STYLE = {
  active:              { background: '#d1fae5', color: '#16a34a' },
  'under-maintenance': { background: '#ede9fe', color: '#6d28d9' },
  disposed:            { background: '#fee2e2', color: '#dc2626' },
  archived:            { background: '#f3f4f6', color: '#6b7280' },
};
const OWNED = (a) => ['active', 'under-maintenance'].includes(String(a.status || 'active').toLowerCase());
const PIE_COLORS = ['#6B3FDB','#2563eb','#0891b2','#16a34a','#dc2626','#db2777','#ca8a04','#6d28d9','#374151'];

const inputStyle = { width:'100%', boxSizing:'border-box', padding:'8px 10px', border:'1px solid #e9e4ff', borderRadius:7, fontSize:13, background:'#fff' };
const labelStyle = { display:'block', fontSize:12, fontWeight:600, color:'#4c1d95', marginBottom:4 };
const filterStyle = { padding:'7px 12px', border:'1px solid #e9e4ff', borderRadius:7, fontSize:13, color:'#374151', background:'#fff' };
const btn = (bg, color) => ({ background: bg, color, border:'none', borderRadius:6, padding:'4px 9px', cursor:'pointer', marginRight:4, fontSize:12, fontWeight:600 });
const primaryBtn = { background:'#6B3FDB', color:'#fff', border:'none', borderRadius:8, padding:'9px 20px', cursor:'pointer', fontWeight:600, fontSize:13 };
const secondaryBtn = { background:'#e9e4ff', color:'#6B3FDB', border:'none', borderRadius:8, padding:'9px 18px', cursor:'pointer', fontWeight:600, fontSize:13 };
const card = { background:'#f5f3ff', borderRadius:10, padding:16, border:'1px solid #e9e4ff' };
const th = { padding:'8px 10px', textAlign:'left', borderBottom:'1px solid #e9e4ff', color:'#4c1d95', fontWeight:600, whiteSpace:'nowrap' };
const td = { padding:'7px 10px' };
const tdR = { ...td, textAlign:'right', whiteSpace:'nowrap', fontVariantNumeric:'tabular-nums' };

function StatusPill({ status }) {
  const s = String(status || 'active').toLowerCase();
  return <span style={{ padding:'2px 8px', borderRadius:12, fontSize:11, fontWeight:600, whiteSpace:'nowrap', ...(STATUS_STYLE[s] || STATUS_STYLE.archived) }}>{STATUS_LABEL[s] || status}</span>;
}

/* ─── component ────────────────────────────────────────────── */
export default function FixedAssets() {
  const { readOnly } = usePageAccess();
  const navigate = useNavigate();
  const { availableFYs, currentFY } = useFY();
  const [tab, setTab]                   = useState('dashboard');
  const [assets, setAssets]             = useState([]);
  const [kpis, setKpis]                 = useState(null);
  const [ledger, setLedger]             = useState(null);
  const [loading, setLoading]           = useState(true);
  const [loadError, setLoadError]       = useState('');
  const [saving, setSaving]             = useState(false);
  const [msg, setMsg]                   = useState({ text:'', type:'' });
  const [form, setForm]                 = useState(EMPTY_FORM);
  const [editAsset, setEditAsset]       = useState(null);
  const [showFormModal, setShowFormModal] = useState(false);
  const [openAsset, setOpenAsset]       = useState(null);
  const [detail, setDetail]             = useState(null);
  const [scheduleAsset, setScheduleAsset] = useState(null);
  const [schedLoading, setSchedLoading] = useState(false);
  const [depStatus, setDepStatus]       = useState(null);
  const [depFY, setDepFY]               = useState(currentFY);
  const [reportFY, setReportFY]         = useState(currentFY);
  const [disposeAsset, setDisposeAsset] = useState(null);
  const [disposeForm, setDisposeForm]   = useState({ disposal_date:'', disposal_value:'', notes:'' });
  const [disposeResult, setDisposeResult] = useState(null);
  const [confirm, setConfirm]           = useState(null);   // { title, message, label, variant, run }
  const [searchText, setSearchText]     = useState('');
  const [filterStatus, setFilterStatus] = useState('owned');
  const [filterCat, setFilterCat]       = useState('');
  const [filterDept, setFilterDept]     = useState('');
  const [filterLedger, setFilterLedger] = useState('');
  const [filterFY, setFilterFY]         = useState('all');
  const [deptList, setDeptList]         = useState([]);
  const [people, setPeople]             = useState([]);
  const [costCentres, setCostCentres]   = useState([]);
  const [suppliers, setSuppliers]       = useState([]);

  const flash = (text, type = 'success') => {
    setMsg({ text, type });
    setTimeout(() => setMsg({ text:'', type:'' }), type === 'error' ? 7000 : 4500);
  };

  const loadAll = useCallback(async () => {
    const [assetsRes, kpisRes, ledgerRes] = await Promise.allSettled([
      api.get('/fixed-assets'),
      api.get('/fixed-assets/kpis'),
      api.get('/fixed-assets/ledger-check'),
    ]);
    if (assetsRes.status === 'fulfilled') {
      setAssets(Array.isArray(assetsRes.value.data) ? assetsRes.value.data : []);
      setLoadError('');
    } else {
      setLoadError(errText(assetsRes.reason, 'Could not load the asset register.'));
    }
    setKpis(kpisRes.status === 'fulfilled' ? kpisRes.value.data : null);
    setLedger(ledgerRes.status === 'fulfilled' ? ledgerRes.value.data : null);
    setLoading(false);
  }, []);

  const loadDepStatus = useCallback(async (fy) => {
    try { const r = await api.get('/fixed-assets/depreciation-status', { params: { fy: fyKey(fy) } }); setDepStatus(r.data); }
    catch { setDepStatus(null); }
  }, []);

  useEffect(() => { loadAll(); }, [loadAll]);
  useEffect(() => { loadDepStatus(depFY); }, [depFY, loadDepStatus]);
  useEffect(() => {
    api.get('/employees?status=active&limit=500')
      .then(r => { const d = r.data?.data || r.data?.employees || r.data; setPeople(Array.isArray(d) ? d : []); })
      .catch(() => setPeople([]));
    api.get('/finance/cost-centers')
      .then(r => { const d = r.data?.data || r.data; setCostCentres(Array.isArray(d) ? d : []); })
      .catch(() => setCostCentres([]));
    api.get('/finance/parties', { params: { party_type: 'Supplier' } })
      .then(r => { const d = r.data?.data || r.data; setSuppliers(Array.isArray(d) ? d : []); })
      .catch(() => setSuppliers([]));
    api.get('/admin/config/departments')
      .then(r => setDeptList(Array.isArray(r.data) ? r.data.map(d => d.name || d) : []))
      .catch(() => setDeptList([]));
  }, []);

  // Choice lists include whatever is already on the assets, so opening an
  // asset to edit never silently swaps its category or department.
  const categories = useMemo(() => [...new Set([...BASE_CATEGORIES, ...assets.map(a => a.category).filter(Boolean)])], [assets]);
  const departments = useMemo(() => [...new Set([...deptList, ...assets.map(a => a.department).filter(Boolean)])].sort(), [deptList, assets]);
  const editCharged = !!editAsset && parseFloat(editAsset.accumulated_depreciation || 0) > 0;
  // The supplier bill this asset raised: once paid or reduced by a debit note,
  // Payables owns it and the asset's cost / supplier / invoice are fixed.
  const billLocked = !!editAsset?.bill_id && (parseFloat(editAsset.bill_paid || 0) > 0
    || Math.abs(parseFloat(editAsset.bill_balance || 0) - parseFloat(editAsset.bill_total || 0)) > 0.005);
  const hasBill = !!editAsset?.bill_id;
  const showSupplierPicker = editAsset ? hasBill : form.entry_mode === 'payable';
  const openBill = (id) => navigate(`/PayablesPage?tab=bills&bill=${encodeURIComponent(id)}`);

  /* ── add / edit ── */
  const openAdd = () => { setForm(EMPTY_FORM); setEditAsset(null); setShowFormModal(true); };
  const closeModal = () => { setShowFormModal(false); setForm(EMPTY_FORM); setEditAsset(null); };
  const startEdit = (a) => {
    setForm({
      ...EMPTY_FORM,
      asset_code: a.asset_code || '', name: a.name || '', category: a.category || 'Other', location: a.location || '',
      department: a.department || '', purchase_date: String(a.purchase_date || '').slice(0, 10),
      purchase_cost: a.purchase_cost ?? '', salvage_value: a.salvage_value ?? '0',
      depreciation_method: a.depreciation_method || 'SLM', wdv_rate: a.wdv_rate ?? '',
      useful_life_years: a.useful_life_years ?? '', vendor: a.vendor || '', supplier_id: a.supplier_id || '',
      invoice_number: a.invoice_number || '', warranty_expiry: String(a.warranty_expiry || '').slice(0, 10),
      insurance_expiry: String(a.insurance_expiry || '').slice(0, 10),
      serial_number: a.serial_number || '', barcode: a.barcode || '', notes: a.notes || '',
      custodian_employee_id: a.custodian_employee_id ?? '', cost_center_id: a.cost_center_id ?? '',
      manufacturer: a.manufacturer || '', model: a.model || '', annual_benefit: a.annual_benefit ?? '',
      status: a.status || 'active',
    });
    setEditAsset(a);
    setOpenAsset(null);
    setShowFormModal(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      const payload = { ...form };
      if (payload.depreciation_method !== 'WDV') payload.wdv_rate = '';
      if (editAsset) {
        delete payload.entry_mode; delete payload.accumulated_depreciation;
        if (editCharged) { delete payload.purchase_cost; delete payload.purchase_date; }
        if (!editAsset.bill_id) delete payload.supplier_id;
        else if (billLocked) { delete payload.supplier_id; delete payload.invoice_number; delete payload.purchase_cost; delete payload.vendor; }
        const r = await api.put(`/fixed-assets/${editAsset.id}`, payload);
        flash(r.data?.vouchers?.length ? `Asset updated · voucher ${r.data.vouchers.join(', ')} posted` : 'Asset updated');
      } else {
        delete payload.status;
        if (!['opening', 'none'].includes(payload.entry_mode)) delete payload.accumulated_depreciation;
        if (payload.entry_mode !== 'payable') delete payload.supplier_id;
        const r = await api.post('/fixed-assets', payload);
        flash(r.data?.voucher
          ? `Asset added · voucher ${r.data.voucher.entry_number} posted${r.data.bill ? ` · supplier bill ${r.data.bill.bill_number} raised in Payables` : ''}`
          : 'Asset added (no voucher)');
      }
      closeModal();
      loadAll();
    } catch (err) { flash(errText(err, 'Save failed'), 'error'); }
    finally { setSaving(false); }
  };

  /* ── schedule / detail ── */
  const loadDetail = useCallback(async (asset) => {
    try { const r = await api.get(`/fixed-assets/${asset.id}/depreciation`); return r.data?.data || null; }
    catch { return null; }
  }, []);
  const openSchedule = async (asset) => {
    setOpenAsset(null);
    setScheduleAsset(asset);
    setTab('schedule');
    setSchedLoading(true);
    setDetail(await loadDetail(asset));
    setSchedLoading(false);
  };
  const openRecord = async (asset) => {
    setOpenAsset(asset);
    setDetail(null);
    setDetail(await loadDetail(asset));
  };

  /* ── dispose / archive / restore ── */
  const startDispose = (a) => {
    setOpenAsset(null);
    setDisposeAsset(a);
    setDisposeForm({ disposal_date: todayYmd(), disposal_value:'', notes:'' });
    setDisposeResult(null);
    setTab('dispose');
  };
  const handleDispose = async (e) => {
    e.preventDefault();
    if (!disposeAsset || saving) return;
    setSaving(true);
    try {
      const res = await api.post(`/fixed-assets/${disposeAsset.id}/dispose`, disposeForm);
      const gain = res.data?.gain_loss ?? 0;
      setDisposeResult({
        gain, voucher: res.data?.journal_entry?.entry_number, dep: res.data?.depreciation_charged,
        msg: gain > 0 ? `Gain on disposal: ${fullINR(gain)}` : gain < 0 ? `Loss on disposal: ${fullINR(Math.abs(gain))}` : 'Sold at book value — no gain or loss',
      });
      loadAll();
    } catch (err) {
      flash(errText(err, 'Dispose failed'), 'error');
    } finally { setSaving(false); }
  };
  const askArchive = (a) => setConfirm({
    title: 'Archive asset', variant: 'danger', label: 'Archive',
    message: `Archive ${a.asset_code} — ${a.name}? Use this only for a row entered by mistake; it leaves the register totals. An asset that was sold or scrapped should be disposed instead.`,
    run: async () => {
      try { await api.delete(`/fixed-assets/${a.id}`); flash(`${a.asset_code} archived`); setOpenAsset(null); loadAll(); }
      catch (err) { flash(errText(err, 'Archive failed'), 'error'); }
    },
  });
  const restore = async (a) => {
    try { await api.post(`/fixed-assets/${a.id}/restore`); flash(`${a.asset_code} restored`); setOpenAsset(null); loadAll(); }
    catch (err) { flash(errText(err, 'Restore failed'), 'error'); }
  };

  /* ── ledger: opening balances and monthly depreciation ── */
  const askPostOpening = () => {
    const n = ledger?.not_in_ledger?.length || 0;
    const date = availableFYs.find(f => f.fy === currentFY)?.startStr || '';
    setConfirm({
      title: 'Put assets on the books', label: 'Post opening balances', variant: 'warning',
      message: `Post an opening voucher, dated ${fmtDate(date)} (first day of this financial year), for ${n} asset(s) that are in the register but not in the ledger: Dr the fixed-asset account (cost), Cr accumulated depreciation (charged before these books), Cr 3005 Opening Balance Equity (the rest).`,
      run: async () => {
        try { const r = await api.post('/fixed-assets/post-opening', date ? { date } : {}); flash(`${r.data.posted} opening voucher(s) posted`); loadAll(); }
        catch (err) { flash(errText(err, 'Posting failed'), 'error'); }
      },
    });
  };
  const askPostMonth = (month) => setConfirm({
    title: `Post depreciation — ${fmtMonth(month)}`, label: 'Post', variant: 'warning',
    message: `Charge ${fmtMonth(month)} depreciation for every asset the company owns, dated the month's last day. An asset already charged for this month is skipped, so running it again changes nothing.`,
    run: async () => {
      try {
        const r = await api.post('/fixed-assets/post-depreciation', { month });
        const d = r.data;
        flash(`${fmtMonth(month)}: ${d.posted} asset(s) charged ${fullINR(d.amount)}${d.skipped ? `, ${d.skipped} skipped` : ''}${d.errors?.length ? ` — ${d.errors.length} failed: ${d.errors[0]}` : ''}`, d.errors?.length ? 'error' : 'success');
        loadAll(); loadDepStatus(depFY);
        if (scheduleAsset) setDetail(await loadDetail(scheduleAsset));
      } catch (err) { flash(errText(err, 'Posting failed'), 'error'); }
    },
  });

  /* ── filters ── */
  const fyRange = availableFYs.find(f => f.fy === filterFY) || null;
  const filtered = assets.filter(a => {
    const q = searchText.trim().toLowerCase();
    const hay = [a.name, a.asset_code, a.department, a.location, a.serial_number, a.custodian_name, a.vendor, a.manufacturer, a.model].filter(Boolean).join(' ').toLowerCase();
    if (q && !hay.includes(q)) return false;
    const st = String(a.status || 'active').toLowerCase();
    if (filterStatus === 'owned' ? !OWNED(a) : filterStatus && st !== filterStatus) return false;
    if (filterCat && a.category !== filterCat) return false;
    if (filterDept && (a.department || 'Unassigned') !== filterDept) return false;
    if (filterLedger === 'in' && !a.in_ledger) return false;
    if (filterLedger === 'out' && a.in_ledger) return false;
    if (fyRange) {
      const d = String(a.purchase_date || '').slice(0, 10);
      if (!d || d < fyRange.startStr || d > fyRange.endStr) return false;
    }
    return true;
  });
  const filtersOn = searchText || filterStatus !== 'owned' || filterCat || filterDept || filterLedger || filterFY !== 'all';
  const clearFilters = () => { setSearchText(''); setFilterStatus('owned'); setFilterCat(''); setFilterDept(''); setFilterLedger(''); setFilterFY('all'); };
  const sum = (rows, k) => rows.reduce((s, a) => s + (parseFloat(a[k]) || 0), 0);

  const exportCsv = () => downloadCsv(`fixed-assets-${todayYmd()}.csv`,
    ['Code','Name','Category','Department','Location','Custodian','Cost centre','Make','Model','Serial','Vendor','Invoice','Purchase date','Cost','Salvage','Accumulated depreciation','Book value','Method','Life (yrs)','WDV rate %','Status','In ledger','Warranty expiry','Insurance expiry','Disposal date','Disposal value'],
    filtered.map(a => [a.asset_code, a.name, a.category, a.department, a.location, a.custodian_name, a.cost_center_name, a.manufacturer, a.model,
      a.serial_number, a.vendor, a.invoice_number, String(a.purchase_date || '').slice(0, 10), a.purchase_cost, a.salvage_value,
      a.accumulated_depreciation, a.current_book_value, a.depreciation_method, a.useful_life_years, a.wdv_rate,
      STATUS_LABEL[a.status] || a.status, a.in_ledger ? 'Yes' : 'No', String(a.warranty_expiry || '').slice(0, 10),
      String(a.insurance_expiry || '').slice(0, 10), String(a.disposal_date || '').slice(0, 10), a.disposal_value]));

  /* ── dashboard data (owned assets only) ── */
  const owned = assets.filter(OWNED);
  const catPieData = Object.entries(owned.reduce((m, a) => { const k = a.category || 'Other'; m[k] = (m[k] || 0) + (parseFloat(a.purchase_cost) || 0); return m; }, {}))
    .map(([name, value]) => ({ name, value: Math.round(value) })).sort((x, y) => y.value - x.value);
  const deptBarData = Object.entries(owned.reduce((m, a) => { const k = a.department || 'Unassigned'; m[k] = (m[k] || 0) + (parseFloat(a.current_book_value) || 0); return m; }, {}))
    .map(([dept, value]) => ({ dept, value: Math.round(value) })).sort((x, y) => y.value - x.value);
  const expiring = (key) => owned
    .filter(a => a[key] && daysFromToday(a[key]) >= 0 && daysFromToday(a[key]) <= 90)
    .sort((x, y) => String(x[key]).localeCompare(String(y[key])));
  const expired = (key) => owned.filter(a => a[key] && daysFromToday(a[key]) < 0).sort((x, y) => String(y[key]).localeCompare(String(x[key])));
  const fullyDep = owned.filter(a => parseFloat(a.current_book_value || 0) <= parseFloat(a.salvage_value || 0) + 1);
  const disposed = assets.filter(a => String(a.status).toLowerCase() === 'disposed');
  const pendingMonths = (depStatus?.months || []).filter(m => m.ended && m.assets === 0);

  /* ─── UI ─────────────────────────────────────────────────── */
  const tabStyle = (t) => ({
    padding: '8px 18px', border: 'none', cursor: 'pointer', borderRadius: '6px 6px 0 0',
    fontWeight: 600, fontSize: 14,
    background: tab === t ? '#6B3FDB' : '#e9e4ff',
    color: tab === t ? '#fff' : '#6B3FDB',
  });
  const fyPicker = (value, onChange) => (
    <select value={value} onChange={e => onChange(e.target.value)} style={filterStyle} title="Financial year">
      {availableFYs.map(f => <option key={f.fy} value={f.fy}>{f.label}</option>)}
    </select>
  );
  const field = (key, label, type = 'text', { req, disabled, hint, ...rest } = {}) => (
    <div key={key}>
      <label style={labelStyle}>{label}{req && ' *'}</label>
      <input type={type} value={form[key] ?? ''} required={!!req} disabled={disabled} {...rest}
        onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))}
        style={{ ...inputStyle, ...(disabled ? { background:'#f3f4f6', color:'#6b7280' } : {}) }} />
      {hint && <div style={{ fontSize:11, color:'#6b7280', marginTop:3 }}>{hint}</div>}
    </div>
  );
  const assetActions = (a, { compact } = {}) => {
    const st = String(a.status || 'active').toLowerCase();
    return (
      <>
        {!readOnly && OWNED(a) && <button style={btn('#ede9fe', '#6B3FDB')} onClick={() => startEdit(a)}>Edit</button>}
        <button style={btn('#e0f2fe', '#0369a1')} onClick={() => openSchedule(a)}>Schedule</button>
        {!readOnly && OWNED(a) && <button style={btn('#fee2e2', '#dc2626')} onClick={() => startDispose(a)}>Dispose</button>}
        {!readOnly && OWNED(a) && !a.in_ledger && !compact && <button style={btn('#f3f4f6', '#6b7280')} onClick={() => askArchive(a)}>Archive</button>}
        {!readOnly && st === 'archived' && <button style={btn('#d1fae5', '#16a34a')} onClick={() => restore(a)}>Restore</button>}
      </>
    );
  };
  const voucherTable = (vouchers) => (
    !vouchers?.length ? <p style={{ fontSize:13, color:'#9ca3af', margin:0 }}>No vouchers for this asset yet.</p> : (
      <div style={{ overflowX:'auto' }}>
        <table style={{ width:'100%', borderCollapse:'collapse', fontSize:12.5 }}>
          <thead><tr style={{ background:'#f5f3ff' }}>
            {['Voucher','Date','Type','Status','Amount','Accounts'].map(h => <th key={h} style={th}>{h}</th>)}
          </tr></thead>
          <tbody>
            {vouchers.map(v => {
              const glLine = (v.lines || []).find(l => l.account_id);
              return (
                <tr key={v.id} style={{ borderBottom:'1px solid #f0ebff' }}>
                  <td style={{ ...td, fontWeight:600, color:'#6B3FDB' }}>{v.entry_number}</td>
                  <td style={{ ...td, whiteSpace:'nowrap' }}>{fmtDate(v.entry_date)}</td>
                  <td style={td}>{v.entry_type || v.reference_type}</td>
                  <td style={td}>{v.status === 'draft' ? <span style={{ color:'#ca8a04', fontWeight:600 }}>Draft — to be posted</span> : v.status}</td>
                  <td style={tdR}>{fullINR(v.amount)}</td>
                  <td style={td}>
                    {(v.lines || []).map((l, i) => (
                      <div key={i} style={{ whiteSpace:'nowrap' }}>
                        {l.debit > 0 ? 'Dr' : 'Cr'} {l.code} {l.name} {fullINR(l.debit || l.credit)}
                      </div>
                    ))}
                    {glLine && (
                      <button style={{ ...btn('transparent', '#6B3FDB'), padding:0, marginTop:2 }}
                        onClick={() => navigate(`/FinanceAccounting?tab=ledger&gl=${encodeURIComponent(glLine.account_id)}&from=${String(v.entry_date).slice(0, 10)}&to=${String(v.entry_date).slice(0, 10)}`)}>
                        Open in General Ledger <ExternalLink size={10} />
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    )
  );

  const formFields = (
    <form onSubmit={handleSubmit}>
      {!editAsset && (
        <div style={{ marginBottom:16 }}>
          <label style={labelStyle}>How did this asset come onto the books? *</label>
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit,minmax(200px,1fr))', gap:8 }}>
            {ENTRY_MODES.map(([k, label, hint]) => (
              <label key={k} style={{ display:'flex', gap:8, alignItems:'flex-start', padding:'8px 10px', borderRadius:8, cursor:'pointer',
                border: `1px solid ${form.entry_mode === k ? '#6B3FDB' : '#e9e4ff'}`, background: form.entry_mode === k ? '#f5f3ff' : '#fff' }}>
                <input type="radio" name="entry_mode" checked={form.entry_mode === k} onChange={() => setForm(f => ({ ...f, entry_mode: k }))} style={{ marginTop:2 }} />
                <span><span style={{ fontSize:13, fontWeight:600, color:'#374151' }}>{label}</span><br /><span style={{ fontSize:11, color:'#6b7280' }}>{hint}</span></span>
              </label>
            ))}
          </div>
        </div>
      )}
      {editCharged && (
        <div style={{ marginBottom:14, padding:'8px 12px', borderRadius:8, background:'#fffbeb', border:'1px solid #fde68a', fontSize:12.5, color:'#92400e' }}>
          Depreciation has been charged on this asset, so its cost and purchase date are fixed. Method, life, rate and salvage changes apply from the next month.
        </div>
      )}
      <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit,minmax(220px,1fr))', gap:14 }}>
        {field('asset_code', 'Asset Code', 'text', { req: true })}
        {field('name', 'Asset Name', 'text', { req: true })}
        <div>
          <label style={labelStyle}>Category *</label>
          <select value={form.category} onChange={e => setForm(f => ({ ...f, category: e.target.value }))} required style={inputStyle}>
            {categories.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        {field('purchase_date', 'Purchase Date', 'date', { req: true, disabled: editCharged, max: todayYmd() })}
        {field('purchase_cost', 'Purchase Cost (₹)', 'number', { req: true, disabled: editCharged || billLocked, min: 1, step: '0.01' })}
        {field('salvage_value', 'Salvage Value (₹)', 'number', { min: 0, step: '0.01', hint: 'Value left at the end of its life. Blank = 5% of cost.' })}
        {!editAsset && ['opening', 'none'].includes(form.entry_mode) &&
          field('accumulated_depreciation', 'Depreciation already charged (₹)', 'number', { min: 0, step: '0.01', hint: 'Up to the day these books start. Book value = cost − this.' })}
        <div>
          <label style={labelStyle}>Depreciation Method *</label>
          <select value={form.depreciation_method} onChange={e => setForm(f => ({ ...f, depreciation_method: e.target.value }))} style={inputStyle}>
            <option value='SLM'>SLM — Straight Line Method</option>
            <option value='WDV'>WDV — Written Down Value</option>
          </select>
        </div>
        {field('useful_life_years', 'Useful Life (Years)', 'number', { req: form.depreciation_method === 'SLM', min: 1, max: 100, step: '0.5' })}
        {form.depreciation_method === 'WDV' && field('wdv_rate', 'Depreciation Rate (% a year)', 'number', { min: 0.01, max: 100, step: '0.01', hint: 'Blank = the rate that brings cost to salvage over the life.' })}
        <div>
          <label style={labelStyle}>Department *</label>
          <select required value={form.department} onChange={e => setForm(f => ({ ...f, department: e.target.value }))} style={inputStyle}>
            <option value="">-- Select Department --</option>
            {departments.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        </div>
        {field('location', 'Location')}
        <div>
          <label style={labelStyle}>Custodian (who holds it)</label>
          <select value={form.custodian_employee_id ?? ''} onChange={e => setForm(f => ({ ...f, custodian_employee_id: e.target.value }))} style={inputStyle}>
            <option value="">— Nobody —</option>
            {people.map(p => <option key={p.id} value={p.id}>{p.name || [p.first_name, p.last_name].filter(Boolean).join(' ')}{p.office_id ? ` (${p.office_id})` : ''}</option>)}
          </select>
        </div>
        <div>
          <label style={labelStyle}>Cost centre</label>
          <select value={form.cost_center_id ?? ''} onChange={e => setForm(f => ({ ...f, cost_center_id: e.target.value }))} style={inputStyle}>
            <option value="">— None —</option>
            {costCentres.map(c => <option key={c.id} value={c.id}>{c.code ? `${c.code} · ` : ''}{c.name}</option>)}
          </select>
        </div>
        {editAsset && (
          <div>
            <label style={labelStyle}>Status</label>
            <select value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value }))} style={inputStyle}>
              <option value="active">Active</option>
              <option value="under-maintenance">Under maintenance</option>
            </select>
          </div>
        )}
        {showSupplierPicker ? (
          <div>
            <label style={labelStyle}>Supplier *</label>
            <select required value={form.supplier_id ?? ''} disabled={billLocked}
              onChange={e => setForm(f => ({ ...f, supplier_id: e.target.value }))}
              style={{ ...inputStyle, ...(billLocked ? { background:'#f3f4f6', color:'#6b7280' } : {}) }}>
              <option value="">-- Select supplier --</option>
              {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <div style={{ fontSize:11, color:'#6b7280', marginTop:3 }}>
              {billLocked ? `Bill ${editAsset.bill_number} is paid or adjusted — fixed.` : 'The supplier bill is raised against this supplier.'}
            </div>
          </div>
        ) : field('vendor', 'Vendor')}
        {field('invoice_number', showSupplierPicker ? 'Supplier Invoice Number' : 'Invoice Number', 'text', {
          req: showSupplierPicker, disabled: billLocked,
          hint: showSupplierPicker ? 'Becomes the bill number in Payables.' : undefined,
        })}
        {field('manufacturer', 'Make / Manufacturer')}
        {field('model', 'Model')}
        {field('serial_number', 'Serial Number')}
        {field('barcode', 'Barcode / Tag')}
        {field('warranty_expiry', 'Warranty Expiry', 'date')}
        {field('insurance_expiry', 'Insurance Expiry', 'date')}
        {field('annual_benefit', 'Yearly income or saving from it (₹)', 'number', { min: 0, placeholder: 'Leave blank if not known' })}
        <div style={{ gridColumn:'1/-1' }}>
          <label style={labelStyle}>Notes</label>
          <textarea value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} rows={2} style={inputStyle} />
        </div>
      </div>

      {form.purchase_cost && (() => {
        const cost    = parseFloat(form.purchase_cost) || 0;
        const salvage = form.salvage_value === '' ? cost * 0.05 : parseFloat(form.salvage_value) || 0;
        const life    = parseFloat(form.useful_life_years) || 5;
        const base    = salvage > 0 ? salvage : cost * 0.05;
        const rate    = parseFloat(form.wdv_rate) || (cost > 0 ? (1 - Math.pow(base / cost, 1 / life)) * 100 : 0);
        const annual  = form.depreciation_method === 'WDV' ? cost * rate / 100 : (cost - salvage) / life;
        const m = /^\d{4}-(\d{2})/.exec(form.purchase_date || '');
        const firstMonths = m ? ((3 - +m[1] + 12) % 12) + 1 : null;
        return (
          <div style={{ marginTop:16, padding:'12px 16px', background:'#f5f3ff', borderRadius:8, border:'1px solid #e9e4ff', fontSize:13, color:'#6b7280' }}>
            <strong style={{ color:'#4c1d95' }}>Depreciation preview</strong>
            <div style={{ marginTop:6 }}>
              Full year ({form.depreciation_method}): <strong style={{ color:'#6B3FDB' }}>{fullINR(Math.round(annual))}</strong>
              {form.depreciation_method === 'SLM'
                ? <span style={{ marginLeft:10 }}>= ({formatINR(cost)} − {formatINR(salvage)}) ÷ {life} yrs</span>
                : <span style={{ marginLeft:10 }}>= {formatINR(cost)} × {rate.toFixed(2)}% (year 1)</span>}
            </div>
            {firstMonths && firstMonths < 12 && (
              <div style={{ marginTop:4 }}>First year is {firstMonths} month{firstMonths > 1 ? 's' : ''} (purchase month to March): {fullINR(Math.round(annual * firstMonths / 12))}</div>
            )}
          </div>
        );
      })()}

      <div style={{ display:'flex', gap:10, marginTop:20 }}>
        <button type='submit' disabled={saving} style={{ ...primaryBtn, opacity: saving ? 0.7 : 1 }}>
          {saving ? 'Saving…' : editAsset ? 'Update Asset' : 'Add Asset'}
        </button>
        <button type='button' onClick={closeModal} style={secondaryBtn}>Cancel</button>
      </div>
    </form>
  );

  const ledgerDiff = ledger && (Math.abs(ledger.difference.cost) > 1 || Math.abs(ledger.difference.accumulated) > 1);

  return (
    <PageShell dock={
      <PageHero
        icon={Wrench}
        eyebrow="Finance"
        title="🏭 Fixed Assets Register"
        subtitle="Every asset the company owns — cost, depreciation, ledger postings and disposals"
        actions={(
          <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
            <button className="plh-cta" onClick={() => navigate('/AssetRegister')} title="Assets across Finance, Maintenance and HR allocations">Asset lifecycle ↗</button>
            <button className="plh-cta" onClick={exportCsv}><Download size={14} style={{ verticalAlign:'-2px' }} /> Export CSV</button>
            {!readOnly && <button className="plh-cta" onClick={openAdd}>+ Add Asset</button>}
          </div>
        )}
      />
    }>
      {readOnly && <ReadOnlyBanner />}

      {msg.text && (
        <div role="status" style={{ marginBottom:12, padding:'10px 16px', borderRadius:8, fontWeight:500, fontSize:14,
          background: msg.type === 'error' ? '#fef2f2' : '#f0fdf4',
          color:      msg.type === 'error' ? '#dc2626'  : '#16a34a',
          border:`1px solid ${msg.type === 'error' ? '#fecaca' : '#bbf7d0'}` }}>
          {msg.text}
        </div>
      )}
      {loadError && (
        <div style={{ marginBottom:12, padding:'10px 16px', borderRadius:8, background:'#fef2f2', color:'#dc2626', border:'1px solid #fecaca', fontSize:14 }}>
          {loadError} <button style={{ ...btn('#fff', '#dc2626'), marginLeft:8 }} onClick={loadAll}>Retry</button>
        </div>
      )}

      <div style={{ display:'flex', gap:4, borderBottom:'2px solid #e9e4ff', flexWrap:'wrap' }}>
        {[
          ['dashboard','Summary'],
          ['register','Asset Register'],
          ['schedule','Depreciation'],
          ['itblocks','Income Tax Blocks'],
          ['dispose','Disposals'],
        ].map(([k,l]) => <button key={k} style={tabStyle(k)} onClick={() => setTab(k)}>{l}</button>)}
      </div>

      <div style={{ background:'#fff', border:'1px solid #e9e4ff', borderTop:'none', borderRadius:'0 8px 8px 8px', padding:20 }}>

        {/* ── DASHBOARD ── */}
        {tab === 'dashboard' && (loading ? <div style={{ textAlign:'center', padding:40, color:'#6B3FDB' }}>Loading…</div> : (
          <div>
            <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit,minmax(190px,1fr))', gap:14, marginBottom:20 }}>
              {[
                { label:'Cost of assets owned',     value: formatINR(kpis?.total_cost),            icon:'🏭', color:'#6B3FDB', go: () => { clearFilters(); setTab('register'); } },
                { label:'Accumulated depreciation', value: formatINR(kpis?.total_accumulated_dep), icon:'📉', color:'#6d28d9', go: () => setTab('schedule') },
                { label:'Net book value',           value: formatINR(kpis?.net_book_value),        icon:'📊', color:'#16a34a', go: () => document.getElementById('fa-by-dept')?.scrollIntoView({ behavior: 'smooth' }) },
                { label:`Assets owned${kpis?.under_maintenance ? ` · ${kpis.under_maintenance} under repair` : ''}`, value: kpis?.total_assets ?? 0, icon:'✅', color:'#0891b2',
                  go: () => { clearFilters(); setTab('register'); } },
              ].map(({ label, value, icon, color, go }) => (
                <button key={label} onClick={go} style={{ ...card, textAlign:'left', cursor:'pointer', padding:'16px 18px' }}>
                  <div style={{ fontSize:24, marginBottom:6 }}>{icon}</div>
                  <div style={{ fontSize:22, fontWeight:700, color }}>{value}</div>
                  <div style={{ fontSize:12, color:'#6b7280', marginTop:4 }}>{label}</div>
                </button>
              ))}
            </div>

            {/* register vs ledger */}
            {ledger && (
              <div style={{ ...card, background: ledgerDiff ? '#fffbeb' : '#f0fdf4', border:`1px solid ${ledgerDiff ? '#fde68a' : '#bbf7d0'}`, marginBottom:20 }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap', gap:10 }}>
                  <h4 style={{ margin:0, color:'#4c1d95', fontSize:14 }}>Register vs ledger {ledgerDiff ? '— does not agree' : '— agrees'}</h4>
                  {!readOnly && ledger.not_in_ledger?.length > 0 && (
                    <button style={primaryBtn} onClick={askPostOpening}>Post opening balances ({ledger.not_in_ledger.length})</button>
                  )}
                </div>
                <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13, marginTop:10 }}>
                  <thead><tr>{['', 'Cost', 'Accumulated depreciation', 'Book value'].map(h => <th key={h} style={{ ...th, textAlign: h ? 'right' : 'left' }}>{h}</th>)}</tr></thead>
                  <tbody>
                    <tr><td style={td}>Asset register</td><td style={tdR}>{fullINR(ledger.register.cost)}</td><td style={tdR}>{fullINR(ledger.register.accumulated)}</td><td style={tdR}>{fullINR(ledger.register.book_value)}</td></tr>
                    <tr><td style={td}>General ledger (fixed-asset and accumulated-depreciation accounts)</td><td style={tdR}>{fullINR(ledger.ledger.cost)}</td><td style={tdR}>{fullINR(ledger.ledger.accumulated)}</td><td style={tdR}>{fullINR(ledger.ledger.book_value)}</td></tr>
                    <tr style={{ fontWeight:700 }}><td style={td}>Difference</td><td style={tdR}>{fullINR(ledger.difference.cost)}</td><td style={tdR}>{fullINR(ledger.difference.accumulated)}</td><td style={tdR}>{fullINR(ledger.difference.cost - ledger.difference.accumulated)}</td></tr>
                  </tbody>
                </table>
                {ledger.accounts?.length > 0 && (
                  <div style={{ fontSize:12, color:'#6b7280', marginTop:8, display:'flex', gap:12, flexWrap:'wrap' }}>
                    {ledger.accounts.map(a => (
                      <button key={a.id} style={{ ...btn('transparent', '#6B3FDB'), padding:0 }}
                        onClick={() => { const f = availableFYs.find(x => x.fy === currentFY); navigate(`/FinanceAccounting?tab=ledger&gl=${encodeURIComponent(a.id)}&from=2000-01-01&to=${f?.endStr || todayYmd()}`); }}>
                        {a.code} {a.name}: {fullINR(Math.abs(a.balance))} {a.balance < 0 ? 'Cr' : 'Dr'} <ExternalLink size={10} />
                      </button>
                    ))}
                  </div>
                )}
                {ledger.not_in_ledger?.length > 0 && (
                  <p style={{ fontSize:12.5, color:'#92400e', margin:'8px 0 0' }}>
                    {ledger.not_in_ledger.length} asset(s) are in the register but were never put on the books: {ledger.not_in_ledger.slice(0, 6).map(a => a.asset_code).join(', ')}{ledger.not_in_ledger.length > 6 ? '…' : ''}.
                    {' '}<button style={{ ...btn('transparent', '#6B3FDB'), padding:0 }} onClick={() => { clearFilters(); setFilterLedger('out'); setTab('register'); }}>Show them</button>
                  </p>
                )}
              </div>
            )}

            {/* depreciation status */}
            {depStatus && (
              <div style={{ ...card, marginBottom:20, display:'flex', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap', gap:10 }}>
                <div style={{ fontSize:13, color:'#374151' }}>
                  <strong style={{ color:'#4c1d95' }}>Monthly depreciation</strong> — last charged: <strong>{depStatus.last_posted_month ? fmtMonth(depStatus.last_posted_month) : 'never'}</strong>.
                  {' '}Posts on the 1st of each month for the month just ended.
                  {pendingMonths.length > 0 && <span style={{ color:'#b45309' }}> {pendingMonths.length} ended month(s) this year not charged.</span>}
                </div>
                <button style={secondaryBtn} onClick={() => setTab('schedule')}>Open Depreciation</button>
              </div>
            )}

            <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit,minmax(320px,1fr))', gap:18, marginBottom:24 }}>
              <div style={card}>
                <h4 style={{ margin:'0 0 12px', color:'#4c1d95', fontSize:14 }}>Cost by category</h4>
                {catPieData.length === 0 ? <p style={{ color:'#9ca3af', fontSize:13 }}>No assets yet.</p> : (
                  <div style={{ height:240 }}>
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie data={catPieData} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={80}
                          onClick={(d) => { clearFilters(); setFilterCat(d.name); setTab('register'); }} style={{ cursor:'pointer' }}>
                          {catPieData.map((_, i) => <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />)}
                        </Pie>
                        <Tooltip formatter={(v) => [fullINR(v), 'Cost']} />
                        <Legend wrapperStyle={{ fontSize:12 }} />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>
              <div style={card}>
                <h4 style={{ margin:'0 0 12px', color:'#4c1d95', fontSize:14 }}>Book value by department</h4>
                {deptBarData.length === 0 ? <p style={{ color:'#9ca3af', fontSize:13 }}>No assets yet.</p> : (
                  <div style={{ height:240 }}>
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={deptBarData} margin={{ top:4, right:12, left:8, bottom:4 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#e9e4ff" />
                        <XAxis dataKey="dept" tick={{ fontSize:11 }} />
                        <YAxis tick={{ fontSize:11 }} tickFormatter={formatINR} width={70} />
                        <Tooltip formatter={(v) => [fullINR(v), 'Book value']} />
                        <Bar dataKey="value" fill="#6B3FDB" radius={[4,4,0,0]} name="Book value" style={{ cursor:'pointer' }}
                          onClick={(d) => { clearFilters(); setFilterDept(d.dept); setTab('register'); }} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>
            </div>

            {fullyDep.length > 0 && (
              <div style={{ marginBottom:20 }}>
                <h4 style={{ color:'#dc2626', marginBottom:10, fontSize:14 }}>⚠️ Fully depreciated — still in use ({fullyDep.length})</h4>
                <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
                  <thead><tr style={{ background:'#fee2e2' }}>
                    {['Code','Name','Category','Cost','Book value','Department'].map(h => <th key={h} style={{ ...th, color:'#dc2626', borderBottom:'1px solid #fecaca' }}>{h}</th>)}
                  </tr></thead>
                  <tbody>
                    {fullyDep.map(a => (
                      <tr key={a.id} {...rowOpen(() => openRecord(a))} style={{ borderBottom:'1px solid #fef2f2', cursor:'pointer' }}>
                        <td style={{ ...td, color:'#dc2626', fontWeight:700 }}>{a.asset_code}</td>
                        <td style={td}>{a.name}</td>
                        <td style={{ ...td, color:'#6b7280' }}>{a.category}</td>
                        <td style={td}>{formatINR(a.purchase_cost)}</td>
                        <td style={{ ...td, color:'#dc2626', fontWeight:600 }}>{formatINR(a.current_book_value)}</td>
                        <td style={{ ...td, color:'#6b7280' }}>{a.department || 'Unassigned'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {[['warranty_expiry', '🛡️ Warranty'], ['insurance_expiry', '📄 Insurance']].map(([key, label]) => {
              const soon = expiring(key), gone = expired(key);
              return (
                <div key={key} style={{ marginBottom:16 }}>
                  <h4 style={{ color:'#6d28d9', marginBottom:10, fontSize:14 }}>{label} expiring in the next 90 days</h4>
                  {soon.length === 0 ? <p style={{ color:'#16a34a', fontSize:13, margin:'0 0 8px' }}>✓ Nothing expiring in the next 90 days.</p> : (
                    <div style={{ display:'flex', flexDirection:'column', gap:8, marginBottom:8 }}>
                      {soon.map(a => {
                        const daysLeft = daysFromToday(a[key]);
                        return (
                          <div key={a.id} {...rowOpen(() => openRecord(a))} style={{ display:'flex', justifyContent:'space-between', alignItems:'center', padding:'10px 14px', borderRadius:8, border:'1px solid #ede9fe', background:'#f5f3ff', cursor:'pointer' }}>
                            <div><span style={{ fontWeight:600, fontSize:13 }}>{a.name}</span><span style={{ color:'#6b7280', fontSize:12, marginLeft:8 }}>{a.asset_code} · {a.department || 'Unassigned'}</span></div>
                            <span style={{ fontSize:12, fontWeight:700, color: daysLeft <= 30 ? '#dc2626' : '#6d28d9' }}>
                              {daysLeft === 0 ? 'Expires today' : `Expires in ${daysLeft}d`} ({fmtDate(a[key])})
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {gone.length > 0 && (
                    <details>
                      <summary style={{ cursor:'pointer', color:'#dc2626', fontWeight:600, fontSize:13, padding:'6px 0', userSelect:'none' }}>
                        ⚠️ {label.replace(/^\S+\s/, '')} expired — action needed ({gone.length})
                      </summary>
                      <div style={{ display:'flex', flexDirection:'column', gap:6, marginTop:8 }}>
                        {gone.map(a => (
                          <div key={a.id} {...rowOpen(() => openRecord(a))} style={{ display:'flex', justifyContent:'space-between', alignItems:'center', padding:'8px 14px', borderRadius:8, border:'1px solid #fecaca', background:'#fef2f2', cursor:'pointer' }}>
                            <div><span style={{ fontWeight:600, fontSize:13 }}>{a.name}</span><span style={{ color:'#6b7280', fontSize:12, marginLeft:8 }}>{a.asset_code} · {a.department || 'Unassigned'}</span></div>
                            <span style={{ fontSize:12, fontWeight:700, color:'#dc2626' }}>Expired {Math.abs(daysFromToday(a[key]))}d ago ({fmtDate(a[key])})</span>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
              );
            })}
          </div>
        ))}

        {/* ── ASSET REGISTER ── */}
        {tab === 'register' && (
          <div>
            <div style={{ display:'flex', gap:10, marginBottom:12, flexWrap:'wrap' }}>
              <input value={searchText} onChange={e => setSearchText(e.target.value)}
                placeholder="Search name, code, serial, location, custodian, vendor…"
                style={{ ...filterStyle, flex:'1 1 220px' }} />
              <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} style={filterStyle}>
                <option value='owned'>Owned (active + under repair)</option>
                <option value=''>All statuses</option>
                <option value='active'>Active</option>
                <option value='under-maintenance'>Under maintenance</option>
                <option value='disposed'>Disposed</option>
                <option value='archived'>Archived</option>
              </select>
              <select value={filterCat} onChange={e => setFilterCat(e.target.value)} style={filterStyle}>
                <option value=''>All categories</option>
                {categories.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <select value={filterDept} onChange={e => setFilterDept(e.target.value)} style={filterStyle}>
                <option value=''>All departments</option>
                {[...new Set(assets.map(a => a.department || 'Unassigned'))].sort().map(d => <option key={d} value={d}>{d}</option>)}
              </select>
              <select value={filterLedger} onChange={e => setFilterLedger(e.target.value)} style={filterStyle}>
                <option value=''>In ledger or not</option>
                <option value='in'>In the ledger</option>
                <option value='out'>Not in the ledger</option>
              </select>
              <select value={filterFY} onChange={e => setFilterFY(e.target.value)} title="Bought in financial year" style={filterStyle}>
                <option value='all'>Bought in any year</option>
                {availableFYs.map(f => <option key={f.fy} value={f.fy}>Bought in {f.label}</option>)}
              </select>
              {filtersOn && <button style={secondaryBtn} onClick={clearFilters}>Clear</button>}
            </div>
            <div style={{ fontSize:12, color:'#6b7280', marginBottom:8 }}>{filtered.length} of {assets.length} assets · click a row to open it</div>

            {loading ? <div style={{ textAlign:'center', padding:40, color:'#6B3FDB' }}>Loading…</div> : (
              <div style={{ overflowX:'auto' }}>
                <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
                  <thead>
                    <tr style={{ background:'#f5f3ff' }}>
                      {['Code','Name','Category','Department','Location','Custodian','Purchased','Cost','Acc. dep.','Book value','Method','Status','Ledger','Actions'].map(h => (
                        <th key={h} style={{ ...th, textAlign: ['Cost','Acc. dep.','Book value'].includes(h) ? 'right' : 'left' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map(a => (
                      <tr key={a.id} {...rowOpen(() => openRecord(a))} style={{ borderBottom:'1px solid #f0ebff', cursor:'pointer', opacity: OWNED(a) ? 1 : 0.7 }}>
                        <td style={{ ...td, color:'#6B3FDB', fontWeight:700, whiteSpace:'nowrap' }}>{a.asset_code}</td>
                        <td style={{ ...td, fontWeight:500 }}>{a.name}</td>
                        <td style={{ ...td, color:'#6b7280' }}>{a.category}</td>
                        <td style={{ ...td, color: a.department ? '#6b7280' : '#6d28d9', fontStyle: a.department ? 'normal' : 'italic' }}>{a.department || 'Unassigned'}</td>
                        <td style={{ ...td, color:'#6b7280' }}>{a.location || '—'}</td>
                        <td style={{ ...td, color:'#6b7280' }}>{a.custodian_name || '—'}</td>
                        <td style={{ ...td, whiteSpace:'nowrap' }}>{fmtDate(a.purchase_date)}</td>
                        <td style={tdR}>{formatINR(a.purchase_cost)}</td>
                        <td style={{ ...tdR, color:'#6d28d9' }}>{formatINR(a.accumulated_depreciation)}</td>
                        <td style={{ ...tdR, fontWeight:600, color:'#16a34a' }}>{formatINR(a.current_book_value)}</td>
                        <td style={td}>
                          <span style={{ padding:'2px 8px', borderRadius:10, fontSize:11, fontWeight:600, background: a.depreciation_method === 'WDV' ? '#ede9fe' : '#e0f2fe', color: a.depreciation_method === 'WDV' ? '#6B3FDB' : '#0369a1' }}>
                            {a.depreciation_method}{a.depreciation_method === 'WDV' && a.wdv_rate ? ` ${parseFloat(a.wdv_rate)}%` : a.useful_life_years ? ` ${parseFloat(a.useful_life_years)}y` : ''}
                          </span>
                        </td>
                        <td style={td}><StatusPill status={a.status} /></td>
                        <td style={td}>{a.in_ledger
                          ? <span style={{ color:'#16a34a', fontSize:12, fontWeight:600 }}>✓ Posted</span>
                          : <span style={{ color:'#b45309', fontSize:12, fontWeight:600 }} title="No purchase or opening voucher">Not posted</span>}</td>
                        <td style={{ ...td, whiteSpace:'nowrap' }}>{assetActions(a)}</td>
                      </tr>
                    ))}
                    {filtered.length === 0 && (
                      <tr><td colSpan={14} style={{ textAlign:'center', padding:30, color:'#9ca3af' }}>
                        {assets.length === 0 ? 'No assets yet — use + Add Asset.' : 'No assets match these filters.'}
                      </td></tr>
                    )}
                  </tbody>
                  {filtered.length > 0 && (
                    <tfoot>
                      <tr style={{ background:'#ede9fe', fontWeight:700 }}>
                        <td style={td} colSpan={7}>Total ({filtered.length})</td>
                        <td style={tdR}>{formatINR(sum(filtered, 'purchase_cost'))}</td>
                        <td style={tdR}>{formatINR(sum(filtered, 'accumulated_depreciation'))}</td>
                        <td style={tdR}>{formatINR(sum(filtered, 'current_book_value'))}</td>
                        <td colSpan={4} />
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            )}
          </div>
        )}

        {/* ── DEPRECIATION ── */}
        {tab === 'schedule' && (
          <div>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap', gap:10, marginBottom:10 }}>
              <h3 style={{ color:'#4c1d95', margin:0, fontSize:15 }}>Monthly depreciation posted</h3>
              {fyPicker(depFY, setDepFY)}
            </div>
            <p style={{ fontSize:12.5, color:'#6b7280', margin:'0 0 10px' }}>
              Posts automatically on the 1st of each month for the month just ended (Dr 5040 Depreciation · Cr accumulated depreciation). A month can also be charged here; an asset is never charged twice for the same month.
            </p>
            {depStatus?.annual_run && <p style={{ fontSize:12.5, color:'#92400e', margin:'0 0 10px' }}>{depStatus.annual_run.note}</p>}
            <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(118px,1fr))', gap:8, marginBottom:22 }}>
              {(depStatus?.months || []).map(m => (
                <div key={m.month} style={{ padding:'8px 10px', borderRadius:8, fontSize:12,
                  border:`1px solid ${m.assets ? '#bbf7d0' : m.ended ? '#fde68a' : '#e5e7eb'}`,
                  background: m.assets ? '#f0fdf4' : m.ended ? '#fffbeb' : '#f9fafb' }}>
                  <div style={{ fontWeight:700, color:'#374151' }}>{fmtMonth(m.month)}</div>
                  {m.assets ? <div style={{ color:'#16a34a' }}>{fullINR(m.amount)} · {m.assets}</div>
                    : m.ended ? (
                      readOnly ? <div style={{ color:'#b45309' }}>Not charged</div>
                        : <button style={{ ...btn('#6B3FDB', '#fff'), marginTop:4 }} onClick={() => askPostMonth(m.month)}>Post</button>
                    ) : <div style={{ color:'#9ca3af' }}>Not ended</div>}
                </div>
              ))}
            </div>

            <div style={{ display:'flex', gap:10, alignItems:'center', marginBottom:16, flexWrap:'wrap' }}>
              <label style={{ fontSize:12, fontWeight:600, color:'#4c1d95' }}>Schedule for:</label>
              <select value={scheduleAsset?.id ?? ''} style={{ ...filterStyle, minWidth:260 }}
                onChange={e => { const a = assets.find(x => String(x.id) === e.target.value); if (a) openSchedule(a); }}>
                <option value="">— Pick an asset —</option>
                {assets.filter(a => String(a.status).toLowerCase() !== 'archived').map(a => <option key={a.id} value={a.id}>{a.asset_code} — {a.name}</option>)}
              </select>
            </div>

            {scheduleAsset && (schedLoading ? <div style={{ textAlign:'center', padding:30, color:'#6B3FDB' }}>Loading schedule…</div> : !detail ? (
              <p style={{ color:'#dc2626' }}>Could not load this asset's schedule.</p>
            ) : (
              <div>
                <div style={{ marginBottom:14, padding:'10px 14px', background:'#f5f3ff', borderRadius:8, border:'1px solid #e9e4ff', fontSize:13 }}>
                  <strong style={{ color:'#4c1d95' }}>{detail.asset.name}</strong>
                  <span style={{ color:'#6b7280', marginLeft:10 }}>
                    {detail.asset.asset_code} · {detail.asset.depreciation_method} · Cost {fullINR(detail.asset.purchase_cost)} · Salvage {fullINR(detail.asset.salvage_value)}
                    {detail.asset.useful_life_years ? ` · Life ${parseFloat(detail.asset.useful_life_years)} yrs` : ''} · Bought {fmtDate(detail.asset.purchase_date)}
                    {' '}· Charged so far {fullINR(detail.asset.accumulated_depreciation)} · Book value {fullINR(detail.asset.current_book_value)}
                  </span>
                </div>
                {detail.schedule.length > 0 && (
                  <div style={{ height:200, marginBottom:16 }}>
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={detail.schedule} margin={{ top:4, right:16, left:8, bottom:4 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#e9e4ff" />
                        <XAxis dataKey="fy" tick={{ fontSize:11 }} />
                        <YAxis tick={{ fontSize:11 }} tickFormatter={formatINR} width={70} />
                        <Tooltip formatter={(v) => [fullINR(v), '']} />
                        <Legend />
                        <Line type="monotone" dataKey="closing" stroke="#6B3FDB" strokeWidth={2} dot={{ r:3 }} name="Book value" />
                        <Line type="monotone" dataKey="accumulated" stroke="#0891b2" strokeWidth={2} strokeDasharray="4 4" dot={{ r:3 }} name="Accumulated" />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                )}
                <div style={{ overflowX:'auto' }}>
                  <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
                    <thead><tr style={{ background:'#6B3FDB', color:'#fff' }}>
                      {['Year','Financial year','Months','Opening value','Depreciation','Closing value','Accumulated'].map(h => <th key={h} style={{ padding:'10px 14px', textAlign:'right', fontWeight:600 }}>{h}</th>)}
                    </tr></thead>
                    <tbody>
                      {detail.schedule.map((row, i) => (
                        <tr key={row.fy} style={{ background: row.fy === fyKey(currentFY) ? '#ede9fe' : i % 2 === 0 ? '#f5f3ff' : '#fff', borderBottom:'1px solid #e9e4ff' }}>
                          <td style={{ ...tdR, padding:'9px 14px', fontWeight:600, color:'#4c1d95' }}>{row.year}</td>
                          <td style={{ ...tdR, padding:'9px 14px' }}>FY {row.fy}{row.fy === fyKey(currentFY) ? ' (this year)' : ''}</td>
                          <td style={{ ...tdR, padding:'9px 14px' }}>{row.months}</td>
                          <td style={{ ...tdR, padding:'9px 14px' }}>{fullINR(row.opening)}</td>
                          <td style={{ ...tdR, padding:'9px 14px', color:'#dc2626', fontWeight:500 }}>{fullINR(row.depreciation)}</td>
                          <td style={{ ...tdR, padding:'9px 14px', fontWeight:600, color:'#16a34a' }}>{fullINR(row.closing)}</td>
                          <td style={{ ...tdR, padding:'9px 14px', color:'#6d28d9' }}>{fullINR(row.accumulated)}</td>
                        </tr>
                      ))}
                      {detail.schedule.length === 0 && <tr><td colSpan={7} style={{ textAlign:'center', padding:20, color:'#9ca3af' }}>No depreciation — check the cost and salvage value.</td></tr>}
                    </tbody>
                  </table>
                </div>
                <p style={{ fontSize:12, color:'#6b7280', margin:'8px 0 18px' }}>
                  Planned schedule from cost. The first year counts only the months owned. The monthly posting charges this year's figure ÷ months owned, and never takes book value below salvage.
                </p>
                <h4 style={{ color:'#4c1d95', margin:'0 0 8px', fontSize:14 }}>Vouchers for this asset</h4>
                {voucherTable(detail.vouchers)}
              </div>
            ))}
          </div>
        )}

        {/* By Department — was its own tab; it is the summary split by department (2 Dec 26). */}
        {tab === 'dashboard' && !loading && (
          <div id="fa-by-dept" style={{ marginTop:20 }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:8 }}><h4 style={{ margin:0, color:'#4c1d95', fontSize:14 }}>By department</h4>{fyPicker(reportFY, setReportFY)}</div>
            <DepartmentAssetsPanel fy={fyKey(reportFY)}
              onPickDepartment={(d) => { clearFilters(); setFilterDept(d); setTab('register'); }} />
          </div>
        )}
        {tab === 'itblocks' && (
          <div>
            <div style={{ display:'flex', justifyContent:'flex-end', marginBottom:8 }}>{fyPicker(reportFY, setReportFY)}</div>
            <ItActBlocksPanel fy={fyKey(reportFY)} />
          </div>
        )}

        {/* ── DISPOSALS ── */}
        {tab === 'dispose' && (
          <div>
            {disposeAsset && (disposeResult ? (
              <div style={{ textAlign:'center', padding:30, marginBottom:20, ...card }}>
                <div style={{ fontSize:40, marginBottom:8 }}>{disposeResult.gain >= 0 ? '📈' : '📉'}</div>
                <h3 style={{ color: disposeResult.gain >= 0 ? '#16a34a' : '#dc2626', margin:'0 0 8px' }}>{disposeResult.msg}</h3>
                <p style={{ color:'#6b7280', fontSize:13 }}>
                  <strong>{disposeAsset.name}</strong> is disposed and voucher <strong>{disposeResult.voucher}</strong> is posted to the ledger.
                  {disposeResult.dep?.months > 0 && <> Depreciation for {disposeResult.dep.months} month(s) up to the disposal month ({fullINR(disposeResult.dep.amount)}) was charged first.</>}
                </p>
                <button onClick={() => { setDisposeAsset(null); setDisposeResult(null); }} style={primaryBtn}>Done</button>
              </div>
            ) : (
              <div style={{ maxWidth:560, marginBottom:24 }}>
                <h3 style={{ color:'#4c1d95', margin:'0 0 12px', fontSize:15 }}>Dispose an asset</h3>
                <div style={{ padding:'12px 16px', background:'#fef2f2', borderRadius:8, border:'1px solid #fecaca', marginBottom:16 }}>
                  <strong style={{ color:'#dc2626' }}>{disposeAsset.asset_code} — {disposeAsset.name}</strong>
                  <div style={{ fontSize:13, color:'#6b7280', marginTop:4 }}>
                    Cost {fullINR(disposeAsset.purchase_cost)} · Charged {fullINR(disposeAsset.accumulated_depreciation)} · Book value <strong style={{ color:'#374151' }}>{fullINR(disposeAsset.current_book_value)}</strong>
                  </div>
                  {!disposeAsset.in_ledger && <div style={{ fontSize:12.5, color:'#92400e', marginTop:6 }}>This asset is not in the ledger yet. Post its opening balance first (Dashboard → Register vs ledger).</div>}
                </div>
                <form onSubmit={handleDispose}>
                  <div style={{ marginBottom:14 }}>
                    <label style={labelStyle}>Disposal date *</label>
                    <input type='date' required value={disposeForm.disposal_date} max={todayYmd()} min={String(disposeAsset.purchase_date || '').slice(0, 10)}
                      onChange={e => setDisposeForm(f => ({ ...f, disposal_date: e.target.value }))} style={inputStyle} />
                  </div>
                  <div style={{ marginBottom:14 }}>
                    <label style={labelStyle}>Sale value received (₹) *</label>
                    <input type='number' required min={0} step='0.01' value={disposeForm.disposal_value} placeholder="0 if scrapped for nothing"
                      onChange={e => setDisposeForm(f => ({ ...f, disposal_value: e.target.value }))} style={inputStyle} />
                    {disposeForm.disposal_value !== '' && (() => {
                      const g = parseFloat(disposeForm.disposal_value) - parseFloat(disposeAsset.current_book_value || 0);
                      return <div style={{ marginTop:6, fontSize:12, fontWeight:600, color: g >= 0 ? '#16a34a' : '#dc2626' }}>{g >= 0 ? 'Gain' : 'Loss'} about {fullINR(Math.abs(g))} <span style={{ color:'#6b7280', fontWeight:400 }}>(received into 1001 Cash & Bank)</span></div>;
                    })()}
                    <div style={{ marginTop:6, fontSize:12, color:'#6b7280' }}>
                      What happens: this year's depreciation up to the disposal month is charged first (so the gain or loss may move a little), then the disposal voucher is posted —
                      Dr Cash & Bank (sale value) and Dr accumulated depreciation, Cr the asset's cost, and the difference to Other Income (gain) or Loss on Disposal.
                    </div>
                  </div>
                  <div style={{ marginBottom:14 }}>
                    <label style={labelStyle}>Reason / buyer</label>
                    <textarea value={disposeForm.notes} onChange={e => setDisposeForm(f => ({ ...f, notes: e.target.value }))} rows={2} style={inputStyle} />
                  </div>
                  <div style={{ display:'flex', gap:10 }}>
                    <button type='submit' disabled={saving} style={{ ...primaryBtn, background:'#dc2626', opacity: saving ? 0.7 : 1 }}>{saving ? 'Processing…' : 'Confirm disposal'}</button>
                    <button type='button' onClick={() => setDisposeAsset(null)} style={secondaryBtn}>Cancel</button>
                  </div>
                </form>
              </div>
            ))}

            <h3 style={{ color:'#4c1d95', margin:'0 0 10px', fontSize:15 }}>Disposed assets ({disposed.length})</h3>
            {!disposeAsset && <p style={{ fontSize:12.5, color:'#6b7280', margin:'0 0 10px' }}>To dispose an asset, use Dispose on its row in the Asset Register.</p>}
            {disposed.length === 0 ? <p style={{ color:'#9ca3af', fontSize:13 }}>No asset has been disposed.</p> : (
              <div style={{ overflowX:'auto' }}>
                <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
                  <thead><tr style={{ background:'#f5f3ff' }}>
                    {['Code','Name','Category','Disposed on','Cost','Sale value'].map(h => <th key={h} style={{ ...th, textAlign: ['Cost','Sale value'].includes(h) ? 'right' : 'left' }}>{h}</th>)}
                  </tr></thead>
                  <tbody>
                    {disposed.map(a => (
                      <tr key={a.id} {...rowOpen(() => openRecord(a))} style={{ borderBottom:'1px solid #f0ebff', cursor:'pointer' }}>
                        <td style={{ ...td, fontWeight:700, color:'#6B3FDB' }}>{a.asset_code}</td>
                        <td style={td}>{a.name}</td>
                        <td style={{ ...td, color:'#6b7280' }}>{a.category}</td>
                        <td style={td}>{fmtDate(a.disposal_date)}</td>
                        <td style={tdR}>{fullINR(a.purchase_cost)}</td>
                        <td style={tdR}>{a.disposal_value != null ? fullINR(a.disposal_value) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── ASSET DETAIL ── */}
      {openAsset && (
        <RecordDialog
          width={820}
          title={`${openAsset.asset_code} — ${openAsset.name}`}
          subtitle={[openAsset.category, openAsset.department || 'Unassigned', openAsset.location].filter(Boolean).join(' · ')}
          badge={<StatusPill status={openAsset.status} />}
          onClose={() => setOpenAsset(null)}
          fields={[
            ['Purchase date', fmtDate(openAsset.purchase_date)],
            ['Cost', fullINR(openAsset.purchase_cost)],
            ['Salvage value', fullINR(openAsset.salvage_value)],
            ['Accumulated depreciation', fullINR(openAsset.accumulated_depreciation)],
            ['Book value', fullINR(openAsset.current_book_value)],
            ['Method', `${openAsset.depreciation_method || 'SLM'}${openAsset.wdv_rate ? ` · ${parseFloat(openAsset.wdv_rate)}%` : ''}${openAsset.useful_life_years ? ` · ${parseFloat(openAsset.useful_life_years)} yrs` : ''}`],
            ['In the ledger', openAsset.in_ledger ? 'Yes' : 'No — not posted'],
            ['Custodian', openAsset.custodian_name],
            ['Cost centre', openAsset.cost_center_name],
            ['Vendor', openAsset.vendor],
            ['Invoice', openAsset.invoice_number],
            ['Supplier bill', openAsset.bill_id ? (
              <button type="button" style={{ ...btn('transparent', '#6B3FDB'), padding:0 }} onClick={() => openBill(openAsset.bill_id)}>
                {openAsset.bill_number} · {parseFloat(openAsset.bill_balance || 0) <= 0.005 ? 'paid' : `${fullINR(openAsset.bill_balance)} due`}{openAsset.bill_due_date ? ` by ${fmtDate(openAsset.bill_due_date)}` : ''} <ExternalLink size={10} />
              </button>
            ) : null],
            ['Make', openAsset.manufacturer],
            ['Model', openAsset.model],
            ['Serial number', openAsset.serial_number],
            ['Barcode', openAsset.barcode],
            ['Warranty expiry', openAsset.warranty_expiry ? fmtDate(openAsset.warranty_expiry) : null],
            ['Insurance expiry', openAsset.insurance_expiry ? fmtDate(openAsset.insurance_expiry) : null],
            ['Yearly income / saving', openAsset.annual_benefit != null ? fullINR(openAsset.annual_benefit) : null],
            ['Disposed on', openAsset.disposal_date ? fmtDate(openAsset.disposal_date) : null],
            ['Sale value', openAsset.disposal_value != null ? fullINR(openAsset.disposal_value) : null],
            ['Notes', openAsset.notes],
          ]}
          actions={(
            <>
              <button style={secondaryBtn} onClick={() => navigate('/AssetRegister')}>Lifecycle ↗</button>
              <button style={secondaryBtn} onClick={() => navigate('/MasterDataCenter?tab=assets')}>Maintenance ↗</button>
              {assetActions(openAsset, { compact: false })}
            </>
          )}
        >
          <h4 style={{ color:'#4c1d95', margin:'0 0 8px', fontSize:14 }}>Vouchers</h4>
          {detail ? voucherTable(detail.vouchers) : <p style={{ fontSize:13, color:'#9ca3af' }}>Loading…</p>}
        </RecordDialog>
      )}

      {/* ── ADD / EDIT ASSET ── */}
      {showFormModal && (
        <div role="dialog" aria-modal="true"
          style={{ position:'fixed', inset:0, background:'rgba(76,29,149,0.18)', zIndex:1000, display:'flex', alignItems:'flex-start', justifyContent:'center', overflowY:'auto', padding:'32px 16px' }}
          onClick={e => { if (e.target === e.currentTarget) closeModal(); }}>
          <div style={{ background:'#fff', borderRadius:12, padding:28, width:'100%', maxWidth:920, boxShadow:'0 8px 48px rgba(107,63,219,0.22)', position:'relative' }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:20 }}>
              <h3 style={{ color:'#4c1d95', margin:0, fontSize:18 }}>{editAsset ? `✏️ Edit ${editAsset.asset_code}` : '+ Add New Asset'}</h3>
              <button onClick={closeModal} aria-label="Close"
                style={{ background:'#f5f3ff', border:'none', borderRadius:6, padding:'5px 12px', cursor:'pointer', color:'#6B3FDB', fontWeight:700, fontSize:17, lineHeight:1 }}>✕</button>
            </div>
            {formFields}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={!!confirm}
        title={confirm?.title}
        message={confirm?.message}
        confirmLabel={confirm?.label}
        variant={confirm?.variant || 'warning'}
        onConfirm={async () => { const c = confirm; setConfirm(null); await c?.run?.(); }}
        onCancel={() => setConfirm(null)}
      />
    </PageShell>
  );
}
