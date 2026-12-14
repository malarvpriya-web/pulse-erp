import { useState, useEffect, useCallback, useMemo } from 'react';
import DepartmentSelect from '../components/DepartmentSelect';
import { useSearchParams } from 'react-router-dom';
import {
  Plus, Search, X, CheckCircle, AlertTriangle, Download, Printer, Clock, FileText, Calendar,
  RefreshCw, ThumbsUp, ThumbsDown, CreditCard, AlertCircle, RotateCcw, Pencil, Trash2, Send, FileMinus,
} from 'lucide-react';
import api from '@/services/api/client';
import { fmt, fmtFull, today, addDays, GST_RATES } from '../financeUtils';
import { useFY } from '@/context/FYContext';
import { rowOpen } from '@/components/pulse-ui';
import {
  fmtDate, dayOf, billStatus, statusStyle, statusLabel, errText, downloadCsv, isOpenBill,
} from '../components/payables/payablesUtils';
import './SupplierBills.css';

/**
 * Payables › Supplier Bills (rebuilt 2 Dec 26).
 *
 * Fixed: the supplier picker compared a UUID with parseInt (name and terms
 * never filled); Save Draft saved a pending bill; drafts had no action at all
 * (no edit, submit or delete); nothing could be edited; reject needed no
 * reason; "Overdue" was a status nothing writes, so the tab was always empty;
 * part-paid bills looked unpaid; payment had no bank account and no cap; the
 * view showed no payment history; KPIs were calendar-year and counted
 * unapproved bills as payable. The server now computes totals, GST split and
 * TDS — the figures here are a preview.
 */

const PAYMENT_METHODS = ['NEFT', 'RTGS', 'IMPS', 'Bank Transfer', 'UPI', 'Cheque', 'Cash'];
const STATUS_TABS = [
  { value: '',          label: 'All' },
  { value: 'draft',     label: 'Draft' },
  { value: 'pending',   label: 'Awaiting approval' },
  { value: 'approved',  label: 'Approved · unpaid' },
  { value: 'part_paid', label: 'Part-paid' },
  { value: 'overdue',   label: 'Overdue' },
  { value: 'paid',      label: 'Paid' },
  { value: 'rejected',  label: 'Rejected' },
];
const PRE_LEDGER = ['draft', 'pending', 'rejected'];

const blankItem = () => ({ description: '', quantity: 1, unit_price: '', gst_rate: 18 });
const EMPTY_FORM = () => ({
  id: null, supplier_id: '', po_id: '', bill_number: '', reference: '', department: '', campaign_id: '',
  bill_date: today(), payment_terms: 30, due_date: addDays(today(), 30),
  currency: 'INR', exchange_rate: 1, gst_type: 'intra',
  items: [blankItem()],
  tds_applicable: false, tds_section: '', tds_payee: 'company', pan_available: true, tds_rate: '',
  notes: '',
});

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const toDay = (d) => dayOf(d) || today();
const fmtCell = (v) => `₹${Number(v ?? 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

export default function SupplierBills({ setPage }) {
  const { fyParams } = useFY();
  const [sp, setSp] = useSearchParams();
  const [bills, setBills] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [campaigns, setCampaigns] = useState([]);   // marketing spend picker (8 Dec 26)
  const [banks, setBanks] = useState([]);
  const [tdsMaster, setTdsMaster] = useState({});
  const [forexRates, setForexRates] = useState([]);
  const [pos, setPos] = useState([]);
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);

  const [search, setSearch] = useState(() => sp.get('q') || '');
  const [statusFilter, setStatusFilter] = useState('');
  const [supplierFilter, setSupplierFilter] = useState('');
  const [dateFrom, setDateFrom] = useState(fyParams.fyStart);
  const [dateTo, setDateTo] = useState(fyParams.fyEnd);

  const [form, setForm] = useState(null);           // create / edit dialog
  const [view, setView] = useState(null);           // full bill (GET /bills/:id)
  const [payFor, setPayFor] = useState(null);
  const [payForm, setPayForm] = useState(null);
  const [approveFor, setApproveFor] = useState(null);
  const [rejectFor, setRejectFor] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [toast, setToast] = useState(null);

  const showToast = (msg, type = 'success') => { setToast({ msg, type }); setTimeout(() => setToast(null), 4000); };

  // Follow the global Financial Year.
  useEffect(() => { setDateFrom(fyParams.fyStart); setDateTo(fyParams.fyEnd); }, [fyParams.fyStart, fyParams.fyEnd]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [billsRes, statsRes] = await Promise.all([
        api.get('/finance/bills', { params: { date_from: dateFrom || undefined, date_to: dateTo || undefined } }),
        api.get('/finance/bills/stats', { params: { fy_start: fyParams.fyStart, fy_end: fyParams.fyEnd } }),
      ]);
      setBills(Array.isArray(billsRes.data) ? billsRes.data : []);
      setStats(statsRes.data);
    } catch (e) {
      setBills([]);
      setLoadError(errText(e, 'Could not load bills.'));
    } finally { setLoading(false); }
  }, [dateFrom, dateTo, fyParams.fyStart, fyParams.fyEnd]);

  useEffect(() => { load(); }, [load]);

  // Masters — once.
  useEffect(() => {
    api.get('/finance/parties', { params: { party_type: 'Supplier' } }).then(r => setSuppliers(Array.isArray(r.data) ? r.data : [])).catch(() => {});
    api.get('/marketing/campaigns/options').then(r => setCampaigns(Array.isArray(r.data) ? r.data : [])).catch(() => setCampaigns([]));
    api.get('/finance/bank-accounts').then(r => setBanks((Array.isArray(r.data) ? r.data : r.data?.data || []).filter(b => b.is_active !== false))).catch(() => {});
    api.get('/tds/sections').then(r => setTdsMaster(r.data || {})).catch(() => {});
    api.get('/forex/rates').then(r => setForexRates(r.data?.rates || [])).catch(() => {});
  }, []);

  // ?bill=<id> opens that bill (deep link from AP Ageing / Debit Notes).
  useEffect(() => {
    const id = sp.get('bill');
    if (id) {
      openView(id);
      const next = new URLSearchParams(sp); next.delete('bill');
      setSp(next, { replace: true });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const openView = async (id) => {
    try { const r = await api.get(`/finance/bills/${id}`); setView(r.data); }
    catch (e) { showToast(errText(e, 'Could not open the bill'), 'error'); }
  };
  const refreshView = async (id) => { if (view?.id === id || id) await openView(id ?? view.id); };

  // ── form ─────────────────────────────────────────────────────────────────
  const loadPos = (supplierId) => {
    setPos([]);
    if (!supplierId) return;
    api.get('/finance/bills/purchase-orders', { params: { supplier_id: supplierId } }).then(r => setPos(Array.isArray(r.data) ? r.data : [])).catch(() => {});
  };

  const openCreate = () => { setForm(EMPTY_FORM()); setPos([]); };
  const openEdit = (b) => {
    setForm({
      id: b.id, supplier_id: b.supplier_id || '', po_id: b.po_id || '', bill_number: b.bill_number || '', reference: b.reference || '',
      department: b.department || '', campaign_id: b.campaign_id || '',
      bill_date: b.bill_date ? toDay(b.bill_date) : today(), payment_terms: b.payment_terms ?? 30,
      due_date: b.due_date ? toDay(b.due_date) : '', currency: b.currency || 'INR', exchange_rate: b.exchange_rate || 1,
      gst_type: Number(b.igst) > 0 ? 'inter' : 'intra',
      items: (b.items || []).length ? b.items.map(i => ({ description: i.description || '', quantity: Number(i.quantity) || 1, unit_price: Number(i.unit_price) || 0, gst_rate: Number(i.tax_rate ?? 0) }))
        : [{ description: 'Bill amount', quantity: 1, unit_price: Number(b.subtotal || b.total_amount) || 0, gst_rate: 0 }],
      tds_applicable: Number(b.tds_amount) > 0, tds_section: b.tds_section || '', tds_payee: 'company', pan_available: true,
      tds_rate: Number(b.tds_amount) > 0 ? Number(b.tds_rate) : '', notes: b.notes || '',
    });
    loadPos(b.supplier_id);
  };

  const setF = (patch) => setForm(f => ({ ...f, ...patch }));
  const setItem = (idx, patch) => setForm(f => ({ ...f, items: f.items.map((it, i) => (i === idx ? { ...it, ...patch } : it)) }));

  const preview = useMemo(() => {
    if (!form) return null;
    const lines = form.items.map(i => { const t = r2((Number(i.quantity) || 0) * (Number(i.unit_price) || 0)); return { t, g: r2(t * (Number(i.gst_rate) || 0) / 100) }; });
    const subtotal = r2(lines.reduce((s, l) => s + l.t, 0));
    const gst = r2(lines.reduce((s, l) => s + l.g, 0));
    const total = r2(subtotal + gst);
    const tds = form.tds_applicable ? r2(subtotal * (Number(form.tds_rate) || 0) / 100) : 0;
    return { subtotal, gst, total, tds, net: r2(total - tds), half: r2(gst / 2) };
  }, [form]);

  // The default rate for a section / payee / PAN — from the one TDS master.
  const tdsDefault = (section, payee, pan) => {
    const m = tdsMaster[section];
    if (!m) return '';
    let rate = Number(m.rate_with_pan);
    if (section === '194C' && payee === 'individual') rate = 1;
    if (!pan) rate = Math.max(rate * 2, Number(m.rate_without_pan) || 0, section === '194Q' ? 5 : 20);
    return rate;
  };

  const save = async (status) => {
    if (!form.supplier_id) { showToast('Select the supplier', 'error'); return; }
    // Department: whose spend this is — budgets and department reports count it (2 Dec 26).
    if (!form.department) { showToast('Choose the department this bill is for', 'error'); return; }
    setSubmitting(true);
    const body = {
      supplier_id: form.supplier_id, po_id: form.po_id || null, bill_number: form.bill_number.trim() || null,
      department: form.department,
      // Marketing spend (8 Dec 26): the campaign this bill paid for counts it
      // in that campaign's spend once the bill is approved.
      campaign_id: form.campaign_id || null,
      reference: form.reference, bill_date: form.bill_date, payment_terms: form.payment_terms, due_date: form.due_date,
      currency: form.currency, exchange_rate: form.exchange_rate, gst_type: form.gst_type,
      items: form.items.map(i => ({ description: i.description, quantity: i.quantity, unit_price: i.unit_price, gst_rate: i.gst_rate })),
      tds_applicable: form.tds_applicable, tds_section: form.tds_section, tds_rate: form.tds_rate,
      notes: form.notes, status,
    };
    try {
      const r = form.id ? await api.put(`/finance/bills/${form.id}`, body) : await api.post('/finance/bills', body);
      showToast(status === 'draft' ? `Draft ${r.data.bill_number} saved` : `Bill ${r.data.bill_number} sent for approval`);
      setForm(null);
      if (view?.id === r.data.id) setView(r.data);
      load();
    } catch (e) {
      showToast(errText(e, 'Could not save the bill'), 'error');
    } finally { setSubmitting(false); }
  };

  // ── actions ──────────────────────────────────────────────────────────────
  const act = async (fn, okMsg, billId) => {
    setSubmitting(true);
    try {
      await fn();
      showToast(okMsg);
      load();
      if (billId && view?.id === billId) refreshView(billId);
    } catch (e) {
      showToast(errText(e, 'That did not work'), 'error');
      return false;
    } finally { setSubmitting(false); }
    return true;
  };
  const submitBill = (b) => act(() => api.post(`/finance/bills/${b.id}/submit`), `${b.bill_number} sent for approval`, b.id);
  const deleteBill = (b) => {
    if (!window.confirm(`Delete bill ${b.bill_number}? It is not in the ledger yet, so nothing else changes.`)) return;
    act(() => api.delete(`/finance/bills/${b.id}`), `${b.bill_number} deleted`).then(okd => { if (okd && view?.id === b.id) setView(null); });
  };
  const approve = async () => {
    const okd = await act(() => api.post(`/finance/bills/${approveFor.bill.id}/approve`, { comment: approveFor.comment }), `${approveFor.bill.bill_number} approved and posted to Accounts Payable`, approveFor.bill.id);
    if (okd) setApproveFor(null);
  };
  const reject = async () => {
    if (!rejectFor.reason.trim()) return;
    const okd = await act(() => api.post(`/finance/bills/${rejectFor.bill.id}/reject`, { reason: rejectFor.reason }), `${rejectFor.bill.bill_number} rejected`, rejectFor.bill.id);
    if (okd) setRejectFor(null);
  };

  const openPay = (b) => {
    setPayFor(b);
    setPayForm({ amount: Number(b.balance || 0).toFixed(2), payment_date: today(), payment_method: 'NEFT', bank_account_id: banks.length === 1 ? String(banks[0].id) : '', reference_number: '', notes: '' });
  };
  const pay = async () => {
    const amt = Number(payForm.amount);
    if (!(amt > 0)) { showToast('Enter the amount paid', 'error'); return; }
    if (amt > Number(payFor.balance) + 0.005) { showToast(`Only ${fmtFull(payFor.balance)} is left to pay on this bill`, 'error'); return; }
    if (payForm.payment_method !== 'Cash' && !payForm.bank_account_id) { showToast('Choose the bank account it was paid from', 'error'); return; }
    const okd = await act(() => api.post('/finance/payments', {
      payment_date: payForm.payment_date, amount: amt, payment_method: payForm.payment_method,
      bank_account_id: payForm.payment_method === 'Cash' ? null : payForm.bank_account_id,
      reference_number: payForm.reference_number, notes: payForm.notes,
      allocations: [{ bill_id: payFor.id, amount: amt }],
    }), `Payment of ${fmtFull(amt)} recorded against ${payFor.bill_number}`, payFor.id);
    if (okd) { setPayFor(null); setPayForm(null); }
  };

  const raiseDebitNote = (b) => {
    const next = new URLSearchParams();
    next.set('tab', 'debit-notes'); next.set('bill', String(b.id));
    setSp(next, { replace: false });
  };

  // ── list ─────────────────────────────────────────────────────────────────
  const withStatus = useMemo(() => bills.map(b => ({ ...b, _st: billStatus(b) })), [bills]);
  const base = useMemo(() => {
    const q = search.trim().toLowerCase();
    return withStatus.filter(b => (!q
        || (b.bill_number || '').toLowerCase().includes(q)
        || (b.supplier_name || '').toLowerCase().includes(q)
        || (b.reference || '').toLowerCase().includes(q)
        || (b.po_number || '').toLowerCase().includes(q))
      && (!supplierFilter || String(b.supplier_id) === String(supplierFilter)));
  }, [withStatus, search, supplierFilter]);
  const counts = useMemo(() => base.reduce((m, b) => { m[b._st] = (m[b._st] || 0) + 1; return m; }, {}), [base]);
  const filtered = statusFilter ? base.filter(b => b._st === statusFilter) : base;
  const totals = filtered.reduce((t, b) => ({ total: t.total + Number(b.total_amount || 0), balance: t.balance + (isOpenBill(b) ? Number(b.balance || 0) : 0) }), { total: 0, balance: 0 });

  const exportCsv = () => downloadCsv(`supplier_bills_${today()}.csv`, [
    ['Bill #', 'Supplier', 'PO', 'Reference', 'Bill Date', 'Due Date', 'Taxable', 'CGST', 'SGST', 'IGST', 'TDS', 'Total', 'Net Payable', 'Paid', 'Balance', 'Status'],
    ...filtered.map(b => [b.bill_number, b.supplier_name, b.po_number, b.reference, fmtDate(b.bill_date), fmtDate(b.due_date),
      Number(b.subtotal || 0).toFixed(2), Number(b.cgst || 0).toFixed(2), Number(b.sgst || 0).toFixed(2), Number(b.igst || 0).toFixed(2),
      Number(b.tds_amount || 0).toFixed(2), Number(b.total_amount || 0).toFixed(2), Number(b.net_payable ?? b.total_amount ?? 0).toFixed(2),
      Number(b.paid_amount || 0).toFixed(2), Number(b.balance || 0).toFixed(2), statusLabel(b._st)]),
  ]);

  const resetFilters = () => { setSearch(''); setSupplierFilter(''); setStatusFilter(''); setDateFrom(fyParams.fyStart); setDateTo(fyParams.fyEnd); };
  const filtersOn = search || supplierFilter || statusFilter || dateFrom !== fyParams.fyStart || dateTo !== fyParams.fyEnd;

  const RowActions = ({ b }) => {
    const st = b._st || billStatus(b);
    return (
      <div className="sb-row-actions">
        {st === 'draft' && <button className="sb-action-btn" title="Submit for approval" onClick={() => submitBill(b)}><Send size={13} /></button>}
        {st === 'pending' && <>
          <button className="sb-action-btn sb-approve-btn" title="Approve" onClick={() => setApproveFor({ bill: b, comment: '' })}><ThumbsUp size={13} /></button>
          <button className="sb-action-btn sb-reject-btn" title="Reject" onClick={() => setRejectFor({ bill: b, reason: '' })}><ThumbsDown size={13} /></button>
        </>}
        {st === 'rejected' && <button className="sb-action-btn sb-resubmit-btn" title="Re-submit for approval" onClick={() => submitBill(b)}><RotateCcw size={13} /></button>}
        {isOpenBill(b) && <button className="sb-action-btn sb-pay-btn" title="Record payment" onClick={() => openPay(b)}><CreditCard size={13} /></button>}
        {PRE_LEDGER.includes(st) && <button className="sb-action-btn" title="Edit" onClick={async () => { const r = await api.get(`/finance/bills/${b.id}`).catch(() => null); if (r) openEdit(r.data); }}><Pencil size={13} /></button>}
        {PRE_LEDGER.includes(st) && <button className="sb-action-btn sb-reject-btn" title="Delete" onClick={() => deleteBill(b)}><Trash2 size={13} /></button>}
      </div>
    );
  };

  const vst = view ? billStatus(view) : null;

  return (
    <div className="sb-root">
      {toast && (
        <div className={`sb-toast sb-toast-${toast.type}`} role="status">
          {toast.type === 'success' ? <CheckCircle size={14} /> : <AlertTriangle size={14} />}{toast.msg}
        </div>
      )}

      {/* Toolbar */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
        <p style={{ margin: 0, color: '#6b7280', fontSize: 13 }}>
          Record supplier invoices, approve them into Accounts Payable, and pay them. Financial year {fyParams.fy}.
        </p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="sb-btn-outline" onClick={load} title="Refresh"><RefreshCw size={13} /></button>
          <button className="sb-btn-outline" onClick={exportCsv} disabled={!filtered.length}><Download size={13} /> Export</button>
          <button className="sb-btn-primary" onClick={openCreate}><Plus size={14} /> Record Bill</button>
        </div>
      </div>

      {/* KPIs */}
      <div className="sb-stats">
        <Kpi icon={FileText} tone="#6B3FDB" label="Bills this FY" value={fmt(stats?.totalAmountYtd)} sub={`${stats?.totalBills ?? 0} bills · ${stats?.draftCount ?? 0} drafts`} onClick={() => setStatusFilter('')} />
        <Kpi icon={Clock} tone="#5b21b6" label="Awaiting approval" value={stats?.awaitingApproval ?? 0} sub="not in the ledger yet" onClick={() => setStatusFilter('pending')} />
        <Kpi icon={CreditCard} tone="#3730a3" label="Open payables" value={fmt(stats?.pendingAmount)} sub={`${stats?.dueWeekCount ?? 0} due in 7 days · ${fmt(stats?.dueWeekAmount)}`} onClick={() => setStatusFilter('approved')} />
        <Kpi icon={AlertCircle} tone="#dc2626" label="Overdue" value={fmt(stats?.overdueAmount)} sub={`${stats?.overdueCount ?? 0} bills past due`} onClick={() => setStatusFilter('overdue')} />
        <Kpi icon={CheckCircle} tone="#16a34a" label="Paid this month" value={fmt(stats?.paidMonthAmount)} sub={`${stats?.paidMonthCount ?? 0} bills`} onClick={() => setStatusFilter('paid')} />
      </div>

      {(stats?.overdueCount ?? 0) > 0 && (
        <div className="sb-overdue-alert">
          <AlertTriangle size={15} />
          <span><strong>{stats.overdueCount} bill{stats.overdueCount > 1 ? 's are' : ' is'} overdue</strong> — {fmtFull(stats.overdueAmount)} past due.</span>
          <button className="sb-alert-action" onClick={() => setStatusFilter('overdue')}>View overdue</button>
        </div>
      )}

      {/* Filters */}
      <div className="sb-filter-bar">
        <div className="sb-search">
          <Search size={14} />
          <input placeholder="Search bill #, supplier, PO or reference…" value={search} onChange={e => setSearch(e.target.value)} />
          {search && <button className="sb-clear" onClick={() => setSearch('')}><X size={12} /></button>}
        </div>
        <select className="sb-select-filter" value={supplierFilter} onChange={e => setSupplierFilter(e.target.value)} aria-label="Supplier">
          <option value="">All suppliers</option>
          {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <div className="sb-date-range" title="Bill date">
          <Calendar size={12} />
          <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} aria-label="Bill date from" />
          <span className="sb-date-sep">–</span>
          <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} aria-label="Bill date to" />
        </div>
        {filtersOn && <button className="sb-btn-outline" onClick={resetFilters}><X size={12} /> Reset</button>}
      </div>

      <div className="sb-filter-tabs-row">
        {STATUS_TABS.map(s => {
          const n = s.value ? (counts[s.value] || 0) : base.length;
          return (
            <button key={s.value} className={`sb-filter-tab${statusFilter === s.value ? ' active' : ''}${s.value === 'overdue' && n > 0 ? ' sb-tab-alert' : ''}`} onClick={() => setStatusFilter(s.value)}>
              {s.label} <span style={{ opacity: 0.7 }}>({n})</span>
            </button>
          );
        })}
      </div>

      {/* Table */}
      <div className="sb-table-wrap">
        {loading ? (
          <div className="sb-loading"><div className="sb-spinner" /><p>Loading bills…</p></div>
        ) : loadError ? (
          <div className="sb-empty"><AlertTriangle size={30} color="#dc2626" /><p>{loadError}</p><button className="sb-btn-primary" onClick={load}>Retry</button></div>
        ) : filtered.length === 0 ? (
          <div className="sb-empty">
            <FileText size={36} color="#d1d5db" />
            <p>{filtersOn ? 'No bills match these filters.' : 'No bills in this financial year.'}</p>
            {filtersOn ? <button className="sb-btn-outline" onClick={resetFilters}>Clear filters</button>
              : <button className="sb-btn-primary" onClick={openCreate}><Plus size={14} /> Record a bill</button>}
          </div>
        ) : (
          <table className="sb-table">
            <thead>
              <tr>
                <th>Bill #</th><th>Supplier</th><th>Bill Date</th><th>Due Date</th>
                <th className="sb-th-r">Taxable</th><th className="sb-th-r">GST</th><th className="sb-th-r">TDS</th>
                <th className="sb-th-r">Total</th><th className="sb-th-r">Balance</th><th>Status</th><th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(b => (
                <tr key={b.id} className={`sb-tr${b._st === 'overdue' ? ' sb-tr-overdue' : ''}`} {...rowOpen(() => openView(b.id))}>
                  <td><span className="sb-link">{b.bill_number}</span>{b.po_number && <div style={{ fontSize: 11, color: '#6b7280' }}>PO {b.po_number}</div>}</td>
                  <td><div className="sb-supplier-cell"><div className="sb-supplier-avatar">{(b.supplier_name || 'S').charAt(0)}</div><span>{b.supplier_name || '—'}</span></div></td>
                  <td className="sb-td-date">{fmtDate(b.bill_date)}</td>
                  <td className={b._st === 'overdue' ? 'sb-due-overdue' : ''}>{fmtDate(b.due_date)}</td>
                  <td className="sb-td-r sb-td-sm">{fmtCell(b.subtotal)}</td>
                  <td className="sb-td-r sb-td-sm">{fmtCell(b.tax_amount)}</td>
                  <td className="sb-td-r sb-td-sm">{Number(b.tds_amount) > 0 ? fmtCell(b.tds_amount) : <span className="sb-td-nil">—</span>}</td>
                  <td className="sb-td-r">{fmtCell(b.total_amount)}</td>
                  <td className="sb-td-r sb-td-bold">{isOpenBill(b) ? fmtCell(b.balance) : <span className="sb-td-nil">—</span>}</td>
                  <td><span style={statusStyle(b._st)}>{statusLabel(b._st)}</span></td>
                  <td><RowActions b={b} /></td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={7} style={{ padding: '10px 14px', fontWeight: 700 }}>{filtered.length} bill{filtered.length !== 1 ? 's' : ''}</td>
                <td className="sb-td-r sb-td-bold">{fmtCell(totals.total)}</td>
                <td className="sb-td-r sb-td-bold">{fmtCell(totals.balance)}</td>
                <td colSpan={2} />
              </tr>
            </tfoot>
          </table>
        )}
      </div>

      {/* ── View bill ───────────────────────────────────────────────── */}
      {view && !form && !payFor && !approveFor && !rejectFor && (
        <div className="sb-overlay" onClick={() => setView(null)}>
          <div className="sb-drawer sb-drawer-wide" role="dialog" aria-label={`Bill ${view.bill_number}`} onClick={e => e.stopPropagation()}>
            <div className="sb-drawer-hd">
              <div>
                <h3 className="sb-bill-num">{view.bill_number}</h3>
                <div className="sb-bill-meta">
                  <span style={statusStyle(vst)}>{statusLabel(vst)}</span>
                  <span className="sb-bill-supplier">{view.supplier_name}{view.supplier_gstin ? ` · GSTIN ${view.supplier_gstin}` : ''}</span>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button className="sb-btn-outline" onClick={() => window.print()}><Printer size={13} /> Print</button>
                <button className="sb-icon-btn" onClick={() => setView(null)} aria-label="Close"><X size={18} /></button>
              </div>
            </div>
            <div className="sb-view-body">
              {vst === 'rejected' && view.rejection_reason && (
                <div className="sb-overdue-alert"><AlertTriangle size={15} /><span><strong>Rejected:</strong> {view.rejection_reason}</span></div>
              )}
              <div className="sb-view-amounts">
                <div className="sb-vamt-item"><span>Total</span><strong>{fmtFull(view.total_amount)}</strong></div>
                <div className="sb-vamt-item"><span>TDS</span><strong className={Number(view.tds_amount) > 0 ? 'amber' : ''}>{Number(view.tds_amount) > 0 ? fmtFull(view.tds_amount) : '—'}</strong></div>
                <div className="sb-vamt-item"><span>Paid</span><strong className="green">{fmtFull(view.paid_amount)}</strong></div>
                <div className="sb-vamt-item"><span>Balance</span><strong className={vst === 'overdue' ? 'red' : ''}>{fmtFull(['draft', 'pending', 'rejected'].includes(vst) ? view.net_payable : view.balance)}</strong></div>
              </div>
              <div className="sb-view-grid">
                <div className="sb-view-section">
                  <h4>Bill</h4>
                  <Row k="Supplier invoice #" v={view.bill_number} />
                  <Row k="Bill date" v={fmtDate(view.bill_date)} />
                  <Row k="Department" v={view.department || '—'} />
                  <Row k="Marketing campaign" v={view.campaign_name || '—'} />
                  <Row k="Due date" v={fmtDate(view.due_date)} />
                  <Row k="Payment terms" v={view.payment_terms != null ? (Number(view.payment_terms) === 0 ? 'Due on receipt' : `Net ${view.payment_terms}`) : '—'} />
                  <Row k="Purchase order" v={view.po_number || '—'} />
                  <Row k="Reference" v={view.reference || '—'} />
                  {view.currency && view.currency !== 'INR' && <Row k="Currency" v={`${view.currency} @ ₹${view.exchange_rate}`} />}
                  <Row k="Ledger" v={view.journal_entry_id ? `Posted${view.approved_by_name ? ` · approved by ${view.approved_by_name}` : ''}` : 'Not posted (posts on approval)'} />
                </div>
                <div className="sb-view-section">
                  <h4>Amounts</h4>
                  <Row k="Taxable value" v={fmtFull(view.subtotal)} />
                  {Number(view.cgst) > 0 && <Row k="CGST" v={fmtFull(view.cgst)} />}
                  {Number(view.sgst) > 0 && <Row k="SGST" v={fmtFull(view.sgst)} />}
                  {Number(view.igst) > 0 && <Row k="IGST" v={fmtFull(view.igst)} />}
                  {!(Number(view.cgst) || Number(view.sgst) || Number(view.igst)) && <Row k="GST" v={fmtFull(view.tax_amount)} />}
                  <Row k="Gross total" v={fmtFull(view.total_amount)} strong />
                  {Number(view.tds_amount) > 0 && <Row k={`TDS ${view.tds_section || ''} @ ${Number(view.tds_rate)}%`} v={`– ${fmtFull(view.tds_amount)}`} />}
                  <Row k="Net payable to supplier" v={fmtFull(view.net_payable ?? view.total_amount)} strong />
                </div>
              </div>

              {(view.items || []).length > 0 && (
                <div className="sb-view-items">
                  <h4>Line items</h4>
                  <table className="sb-items-view-table">
                    <thead><tr><th>Description</th><th className="sb-th-r">Qty</th><th className="sb-th-r">Unit price</th><th className="sb-th-r">GST %</th><th className="sb-th-r">Total</th></tr></thead>
                    <tbody>
                      {view.items.map((it, i) => (
                        <tr key={it.id || i}><td>{it.description}</td><td className="sb-th-r">{Number(it.quantity)}</td><td className="sb-th-r">{fmtFull(it.unit_price)}</td><td className="sb-th-r">{it.tax_rate != null ? `${Number(it.tax_rate)}%` : '—'}</td><td className="sb-th-r sb-item-total">{fmtFull(it.amount)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {((view.payments || []).length > 0 || (view.debit_notes || []).length > 0) && (
                <div className="sb-view-items">
                  <h4>Payments & adjustments</h4>
                  <table className="sb-items-view-table">
                    <thead><tr><th>Date</th><th>Document</th><th>Detail</th><th className="sb-th-r">Amount</th></tr></thead>
                    <tbody>
                      {(view.payments || []).map(p => (
                        <tr key={`p${p.id}`}><td>{fmtDate(p.payment_date)}</td><td>{p.payment_number}</td><td>{p.payment_method}{p.reference_number ? ` · ${p.reference_number}` : ''}</td><td className="sb-th-r">{fmtFull(p.allocated_amount)}</td></tr>
                      ))}
                      {(view.debit_notes || []).map(d => (
                        <tr key={`d${d.id}`}><td>{fmtDate(d.debit_note_date)}</td><td>{d.debit_note_number}</td><td>Debit note · {d.status}</td><td className="sb-th-r">{d.status === 'issued' ? fmtFull(d.bill_adjusted) : '—'}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {view.notes && <div style={{ fontSize: 13, color: '#4b5563' }}><strong>Notes:</strong> {view.notes}</div>}

              <div className="sb-view-actions">
                {PRE_LEDGER.includes(vst) && <button className="sb-btn-outline" onClick={() => openEdit(view)}><Pencil size={14} /> Edit</button>}
                {vst === 'draft' && <button className="sb-btn-primary" onClick={() => submitBill(view)} disabled={submitting}><Send size={14} /> Submit for approval</button>}
                {vst === 'pending' && <>
                  <button className="sb-approve-full-btn" onClick={() => setApproveFor({ bill: view, comment: '' })}><ThumbsUp size={14} /> Approve</button>
                  <button className="sb-reject-full-btn" onClick={() => setRejectFor({ bill: view, reason: '' })}><ThumbsDown size={14} /> Reject</button>
                </>}
                {vst === 'rejected' && <button className="sb-resubmit-full-btn" onClick={() => submitBill(view)}><RotateCcw size={14} /> Re-submit</button>}
                {isOpenBill(view) && <button className="sb-pay-full-btn" onClick={() => openPay(view)}><CreditCard size={14} /> Record payment</button>}
                {!PRE_LEDGER.includes(vst) && <button className="sb-btn-outline" onClick={() => { setView(null); raiseDebitNote(view); }}><FileMinus size={14} /> Raise debit note</button>}
                {PRE_LEDGER.includes(vst) && <button className="sb-btn-outline" style={{ color: '#b91c1c' }} onClick={() => deleteBill(view)}><Trash2 size={14} /> Delete</button>}
                {vst === 'paid' && <div className="sb-paid-badge"><CheckCircle size={16} color="#10b981" /> Fully settled</div>}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Approve ─────────────────────────────────────────────────── */}
      {approveFor && (
        <div className="sb-overlay sb-modal-center" onClick={() => setApproveFor(null)}>
          <div className="sb-confirm-modal" role="dialog" aria-label="Approve bill" onClick={e => e.stopPropagation()}>
            <div className="sb-confirm-hd sb-confirm-approve"><ThumbsUp size={18} /><h3>Approve bill</h3></div>
            <div className="sb-confirm-body">
              <p><strong>{approveFor.bill.bill_number}</strong> · {approveFor.bill.supplier_name}<br />
                <span className="sb-sub">Approving posts it to the ledger: expense / input GST, TDS payable, Accounts Payable {fmtFull(approveFor.bill.net_payable ?? approveFor.bill.total_amount)}.</span></p>
              <div className="sb-field"><label>Comment (optional)</label>
                <textarea rows={2} value={approveFor.comment} onChange={e => setApproveFor(m => ({ ...m, comment: e.target.value }))} /></div>
            </div>
            <div className="sb-confirm-footer">
              <button className="sb-btn-outline" onClick={() => setApproveFor(null)}>Cancel</button>
              <button className="sb-approve-full-btn" onClick={approve} disabled={submitting}><ThumbsUp size={13} /> {submitting ? 'Approving…' : 'Approve & post'}</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Reject ──────────────────────────────────────────────────── */}
      {rejectFor && (
        <div className="sb-overlay sb-modal-center" onClick={() => setRejectFor(null)}>
          <div className="sb-confirm-modal" role="dialog" aria-label="Reject bill" onClick={e => e.stopPropagation()}>
            <div className="sb-confirm-hd sb-confirm-reject"><ThumbsDown size={18} /><h3>Reject bill</h3></div>
            <div className="sb-confirm-body">
              <p><strong>{rejectFor.bill.bill_number}</strong> · {rejectFor.bill.supplier_name}</p>
              <div className="sb-field"><label>Reason *</label>
                <textarea rows={3} placeholder="What has to be fixed before this can be approved?" value={rejectFor.reason} onChange={e => setRejectFor(m => ({ ...m, reason: e.target.value }))} /></div>
            </div>
            <div className="sb-confirm-footer">
              <button className="sb-btn-outline" onClick={() => setRejectFor(null)}>Cancel</button>
              <button className="sb-reject-full-btn" onClick={reject} disabled={submitting || !rejectFor.reason.trim()}><ThumbsDown size={13} /> Reject</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Pay ─────────────────────────────────────────────────────── */}
      {payFor && payForm && (
        <div className="sb-overlay" onClick={() => setPayFor(null)}>
          <div className="sb-drawer" role="dialog" aria-label="Record payment" onClick={e => e.stopPropagation()}>
            <div className="sb-drawer-hd">
              <div><h3>Record payment</h3>
                <p className="sb-drawer-sub">{payFor.bill_number} · {payFor.supplier_name} · balance {fmtFull(payFor.balance)}</p></div>
              <button className="sb-icon-btn" onClick={() => setPayFor(null)} aria-label="Close"><X size={18} /></button>
            </div>
            <div className="sb-form-body">
              <div className="sb-form-row">
                <div className="sb-field"><label>Amount *</label>
                  <input type="number" step="0.01" min="0.01" max={payFor.balance} value={payForm.amount} onChange={e => setPayForm(f => ({ ...f, amount: e.target.value }))} /></div>
                <div className="sb-field"><label>Payment date *</label>
                  <input type="date" max={today()} value={payForm.payment_date} onChange={e => setPayForm(f => ({ ...f, payment_date: e.target.value }))} /></div>
              </div>
              <div className="sb-form-row">
                <div className="sb-field"><label>Method *</label>
                  <select value={payForm.payment_method} onChange={e => setPayForm(f => ({ ...f, payment_method: e.target.value }))}>
                    {PAYMENT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                  </select></div>
                <div className="sb-field"><label>Paid from {payForm.payment_method === 'Cash' ? '' : '*'}</label>
                  <select value={payForm.bank_account_id} disabled={payForm.payment_method === 'Cash'} onChange={e => setPayForm(f => ({ ...f, bank_account_id: e.target.value }))}>
                    <option value="">{payForm.payment_method === 'Cash' ? 'Cash in hand' : '— Select bank account —'}</option>
                    {banks.map(b => <option key={b.id} value={b.id}>{b.account_name}{b.bank_name ? ` · ${b.bank_name}` : ''}</option>)}
                  </select></div>
              </div>
              <div className="sb-field"><label>UTR / cheque / reference</label>
                <input value={payForm.reference_number} onChange={e => setPayForm(f => ({ ...f, reference_number: e.target.value }))} placeholder="UTR or cheque number" /></div>
              <div className="sb-field"><label>Notes</label>
                <textarea rows={2} value={payForm.notes} onChange={e => setPayForm(f => ({ ...f, notes: e.target.value }))} /></div>
              <p className="sb-drawer-sub">Posts Dr Accounts Payable / Cr the bank account's ledger, and adds the bank book line used for reconciliation. For many bills at once use Payments → AP Payment Batches.</p>
              <div className="sb-form-footer">
                <button className="sb-btn-outline" onClick={() => setPayFor(null)}>Cancel</button>
                <button className="sb-btn-primary" onClick={pay} disabled={submitting}>{submitting ? 'Recording…' : 'Record payment'}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Create / edit ───────────────────────────────────────────── */}
      {form && (
        <div className="sb-overlay" onClick={() => setForm(null)}>
          <div className="sb-drawer sb-drawer-wide" role="dialog" aria-label={form.id ? 'Edit bill' : 'Record bill'} onClick={e => e.stopPropagation()}>
            <div className="sb-drawer-hd">
              <div><h3>{form.id ? `Edit bill ${form.bill_number}` : 'Record supplier bill'}</h3>
                <p className="sb-drawer-sub">Totals, GST and TDS are worked out from the lines; the bill posts to the ledger only when approved.</p></div>
              <button className="sb-icon-btn" onClick={() => setForm(null)} aria-label="Close"><X size={18} /></button>
            </div>
            <div className="sb-form-body">
              <div className="sb-form-row">
                <div className="sb-field"><label>Supplier *</label>
                  <select value={form.supplier_id} onChange={e => {
                    const s = suppliers.find(x => String(x.id) === e.target.value);
                    const terms = s?.payment_terms != null && s.payment_terms !== '' ? parseInt(s.payment_terms, 10) || form.payment_terms : form.payment_terms;
                    setF({ supplier_id: e.target.value, po_id: '', payment_terms: terms, due_date: addDays(form.bill_date, terms) });
                    loadPos(e.target.value);
                  }}>
                    <option value="">— Select supplier —</option>
                    {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select></div>
                <div className="sb-field"><label htmlFor="sb-department">Department *</label>
                  <DepartmentSelect id="sb-department" value={form.department} onChange={v => setF({ department: v })} /></div>
                <div className="sb-field"><label htmlFor="sb-campaign" title="Counts this bill (before GST) as that campaign's spend once approved">Marketing campaign</label>
                  <select id="sb-campaign" value={form.campaign_id} onChange={e => setF({ campaign_id: e.target.value })}>
                    <option value="">— Not campaign spend —</option>
                    {campaigns.map(c => <option key={c.id} value={c.id}>{c.campaign_code ? `${c.campaign_code} · ` : ''}{c.name}{c.status && !['active', 'paused', 'draft'].includes(c.status) ? ` (${c.status})` : ''}</option>)}
                  </select></div>
                <div className="sb-field"><label>Supplier invoice #</label>
                  <input value={form.bill_number} onChange={e => setF({ bill_number: e.target.value })} placeholder="As printed on their invoice" /></div>
                <div className="sb-field"><label>Against purchase order</label>
                  <select value={form.po_id} onChange={e => { const p = pos.find(x => String(x.id) === e.target.value); setF({ po_id: e.target.value, ...(p?.department ? { department: p.department } : {}) }); }} disabled={!form.supplier_id}>
                    <option value="">{form.supplier_id ? (pos.length ? '— No PO (non-PO spend) —' : 'No approved POs for this supplier') : 'Select the supplier first'}</option>
                    {pos.map(p => <option key={p.id} value={p.id}>{p.po_number} · {fmtDate(p.po_date)} · {fmt(p.total_amount)}</option>)}
                  </select></div>
              </div>
              <div className="sb-form-row">
                <div className="sb-field"><label>Bill date *</label>
                  <input type="date" value={form.bill_date} onChange={e => setF({ bill_date: e.target.value, due_date: addDays(e.target.value, Number(form.payment_terms) || 0) })} /></div>
                <div className="sb-field"><label>Payment terms</label>
                  <select value={form.payment_terms} onChange={e => { const n = parseInt(e.target.value, 10); setF({ payment_terms: n, due_date: addDays(form.bill_date, n) }); }}>
                    {[...new Set([0, 7, 15, 30, 45, 60, 90, Number(form.payment_terms) || 0])].sort((a, b) => a - b).map(n => <option key={n} value={n}>{n === 0 ? 'Due on receipt' : `Net ${n}`}</option>)}
                  </select></div>
                <div className="sb-field"><label>Due date *</label>
                  <input type="date" min={form.bill_date} value={form.due_date} onChange={e => setF({ due_date: e.target.value })} /></div>
                <div className="sb-field"><label>Your reference</label>
                  <input value={form.reference} onChange={e => setF({ reference: e.target.value })} placeholder="GRN, contract, cost centre…" /></div>
              </div>
              <div className="sb-form-row">
                <div className="sb-field"><label>GST type</label>
                  <select value={form.gst_type} onChange={e => setF({ gst_type: e.target.value })}>
                    <option value="intra">Intra-state — CGST + SGST</option>
                    <option value="inter">Inter-state — IGST</option>
                  </select></div>
                <div className="sb-field"><label>Currency</label>
                  <select value={form.currency} onChange={e => {
                    const code = e.target.value;
                    const m = forexRates.find(r => r.from_currency === code);
                    setF({ currency: code, exchange_rate: code === 'INR' ? 1 : (m ? m.rate : form.exchange_rate) });
                  }}>
                    <option value="INR">INR — Indian Rupee</option>
                    {forexRates.map(r => <option key={r.from_currency} value={r.from_currency}>{r.from_currency} — {r.currency_name}</option>)}
                  </select></div>
                {form.currency !== 'INR' && (
                  <div className="sb-field"><label>Rate (1 {form.currency} = ₹)</label>
                    <input type="number" step="0.0001" min="0" value={form.exchange_rate} onChange={e => setF({ exchange_rate: e.target.value })} /></div>
                )}
              </div>

              <div className="sb-items-section">
                <div className="sb-items-hd"><span>Line items</span>
                  <button type="button" className="sb-add-item" onClick={() => setF({ items: [...form.items, blankItem()] })}><Plus size={12} /> Add line</button></div>
                <table className="sb-items-table">
                  <thead><tr><th style={{ width: '40%' }}>Description</th><th style={{ width: '10%' }}>Qty</th><th style={{ width: '16%' }}>Unit price</th><th style={{ width: '12%' }}>GST %</th><th style={{ width: '16%' }}>Total</th><th style={{ width: '6%' }} /></tr></thead>
                  <tbody>
                    {form.items.map((it, idx) => {
                      const t = (Number(it.quantity) || 0) * (Number(it.unit_price) || 0);
                      return (
                        <tr key={idx}>
                          <td><input value={it.description} onChange={e => setItem(idx, { description: e.target.value })} placeholder="What was bought" /></td>
                          <td><input type="number" min="0" step="any" value={it.quantity} onChange={e => setItem(idx, { quantity: e.target.value })} /></td>
                          <td><input type="number" min="0" step="0.01" value={it.unit_price} onChange={e => setItem(idx, { unit_price: e.target.value })} /></td>
                          <td><select value={it.gst_rate} onChange={e => setItem(idx, { gst_rate: e.target.value })}>
                            {[...new Set([...GST_RATES, Number(it.gst_rate) || 0])].map(r => <option key={r} value={r}>{r}%</option>)}
                          </select></td>
                          <td className="sb-td-r sb-td-bold">{fmtFull(t * (1 + (Number(it.gst_rate) || 0) / 100))}</td>
                          <td>{form.items.length > 1 && <button type="button" className="sb-remove-item" aria-label="Remove line" onClick={() => setF({ items: form.items.filter((_, i) => i !== idx) })}><X size={12} /></button>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="sb-tds-section">
                <div className="sb-tds-hd"><span>TDS deduction</span>
                  <label className="sb-toggle">
                    <input type="checkbox" checked={form.tds_applicable} onChange={e => setF({ tds_applicable: e.target.checked, tds_section: '', tds_rate: '' })} />
                    <span className="sb-toggle-slider" /><span className="sb-toggle-label">{form.tds_applicable ? 'Deduct TDS' : 'No TDS'}</span>
                  </label></div>
                {form.tds_applicable && (
                  <div className="sb-tds-fields">
                    <div className="sb-form-row">
                      <div className="sb-field"><label>Section *</label>
                        <select value={form.tds_section} onChange={e => setF({ tds_section: e.target.value, tds_rate: tdsDefault(e.target.value, form.tds_payee, form.pan_available) })}>
                          <option value="">— Select section —</option>
                          {Object.entries(tdsMaster).map(([k, v]) => <option key={k} value={k}>{k} — {v.description}</option>)}
                        </select></div>
                      <div className="sb-field"><label>Payee type</label>
                        <select value={form.tds_payee} onChange={e => setF({ tds_payee: e.target.value, tds_rate: tdsDefault(form.tds_section, e.target.value, form.pan_available) })}>
                          <option value="company">Company / firm / LLP</option><option value="individual">Individual / HUF</option>
                        </select></div>
                      <div className="sb-field"><label>PAN on record?</label>
                        <select value={form.pan_available ? 'yes' : 'no'} onChange={e => { const pan = e.target.value === 'yes'; setF({ pan_available: pan, tds_rate: tdsDefault(form.tds_section, form.tds_payee, pan) }); }}>
                          <option value="yes">Yes — normal rate</option><option value="no">No — sec 206AA higher rate</option>
                        </select></div>
                      <div className="sb-field"><label>Rate %</label>
                        <input type="number" step="0.01" min="0" max="100" value={form.tds_rate} onChange={e => setF({ tds_rate: e.target.value })} /></div>
                    </div>
                    {tdsMaster[form.tds_section]?.note && <div className="sb-tds-info">{tdsMaster[form.tds_section].note}</div>}
                  </div>
                )}
              </div>

              <div className="sb-totals"><div className="sb-totals-box">
                <div className="sb-total-row"><span>Taxable value</span><span>{fmtFull(preview.subtotal)}</span></div>
                {form.gst_type === 'intra'
                  ? <><div className="sb-total-row"><span>CGST</span><span>{fmtFull(preview.half)}</span></div><div className="sb-total-row"><span>SGST</span><span>{fmtFull(preview.gst - preview.half)}</span></div></>
                  : <div className="sb-total-row"><span>IGST</span><span>{fmtFull(preview.gst)}</span></div>}
                <div className="sb-total-row sb-total-final"><span>Gross total</span><span>{fmtFull(preview.total)}</span></div>
                {form.tds_applicable && <div className="sb-total-row sb-tds-deduct"><span>TDS {form.tds_section} @ {Number(form.tds_rate) || 0}%</span><span>– {fmtFull(preview.tds)}</span></div>}
                <div className="sb-total-row sb-total-net"><span>Net payable to supplier</span><span>{fmtFull(preview.net)}</span></div>
              </div></div>

              <div className="sb-field"><label>Notes</label>
                <textarea rows={2} value={form.notes} onChange={e => setF({ notes: e.target.value })} placeholder="Internal notes" /></div>

              <div className="sb-form-footer">
                <button className="sb-btn-outline" onClick={() => setForm(null)}>Cancel</button>
                <button className="sb-btn-outline" onClick={() => save('draft')} disabled={submitting}>Save draft</button>
                <button className="sb-btn-primary" onClick={() => save('pending')} disabled={submitting}>{submitting ? 'Saving…' : 'Submit for approval'}</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Kpi({ icon: Icon, tone, label, value, sub, onClick }) {
  return (
    <button type="button" className="sb-stat" onClick={onClick} style={{ textAlign: 'left', cursor: 'pointer', border: 'none', font: 'inherit' }}>
      <div className="sb-stat-icon" style={{ background: `${tone}1a`, color: tone }}><Icon size={16} /></div>
      <div>
        <span className="sb-stat-label">{label}</span>
        <span className="sb-stat-val">{value}</span>
        <span className="sb-stat-sub">{sub}</span>
      </div>
    </button>
  );
}

function Row({ k, v, strong }) {
  return <div className={`sb-view-row${strong ? ' sb-row-total' : ''}`}><span>{k}</span><strong>{v}</strong></div>;
}
