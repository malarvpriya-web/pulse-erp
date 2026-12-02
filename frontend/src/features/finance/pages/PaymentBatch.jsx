import { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import {
  Plus, Search, X, CheckCircle, AlertTriangle, Download,
  Building2, FileText, ThumbsUp, ThumbsDown, Play, Clock, IndianRupee,
  ChevronRight, Banknote, Smartphone, Receipt, AlertCircle, Calendar,
  Landmark, Edit2, Trash2, ShieldAlert,
} from 'lucide-react';
import api from '@/services/api/client';
import { useAuth } from '@/context/AuthContext';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { fmt, fmtFull, today, localDate, escapeHtml, csvCell } from '../financeUtils';
import './PaymentBatch.css';
import { PageHero, PageShell } from '@/components/pulse-ui';

const PaymentGatewayPanel = lazy(() => import('@/components/finance/PaymentGatewayPanel'));
const BankAccountsPanel   = lazy(() => import('@/features/finance/pages/BankAccounts'));
const PDCPanel            = lazy(() => import('@/features/finance/pages/PDCManagement'));
const ForexPanel          = lazy(() => import('@/features/finance/pages/ForexManagement'));

// ── constants ─────────────────────────────────────────────────────────────────
const PAYMENT_METHODS = [
  { value: 'neft',   label: 'NEFT',   icon: Banknote   },
  { value: 'rtgs',   label: 'RTGS',   icon: Banknote   },
  { value: 'imps',   label: 'IMPS',   icon: Smartphone },
  { value: 'upi',    label: 'UPI',    icon: Smartphone },
  { value: 'cheque', label: 'Cheque', icon: Receipt     },
  { value: 'cash',   label: 'Cash',   icon: IndianRupee  },
];

const BANK_FILE_FORMATS = [
  { value: 'sbi',     label: 'SBI'         },
  { value: 'hdfc',    label: 'HDFC'        },
  { value: 'icici',   label: 'ICICI'       },
  { value: 'generic', label: 'Generic CSV' },
];

const PAGE_TABS = [
  { key: 'batches', label: 'AP Payment Batches' },
  { key: 'bank',    label: 'Bank Accounts'      },
  { key: 'pdc',     label: 'PDC Management'     },
  { key: 'gateway', label: 'Payment Collection' },
  { key: 'forex',   label: 'Forex'              },
];

const statusMeta = (s) => {
  const map = {
    draft:            { bg: '#f3f4f6', color: '#6b7280', label: 'Draft'            },
    pending_approval: { bg: '#ede9fe', color: '#5b21b6', label: 'Pending Approval' },
    approved:         { bg: '#dbeafe', color: '#1d4ed8', label: 'Approved'         },
    processed:        { bg: '#dcfce7', color: '#16a34a', label: 'Processed'        },
    rejected:         { bg: '#fee2e2', color: '#dc2626', label: 'Rejected'         },
  };
  return map[s] || { bg: '#f3f4f6', color: '#6b7280', label: s || 'Unknown' };
};

// A maker may change, resubmit or delete these; anything later belongs to the checker.
const EDITABLE = ['draft', 'rejected'];

const emptyItem = () => ({
  supplier_id: '', supplier_name: '', bill_id: '', bill_ref: '',
  amount: '', method: 'neft', reference: '', notes: '',
});

const emptyForm = () => ({
  batch_number: '', batch_date: today(),
  bank_account_id: '', payment_method_default: 'neft', notes: '',
  items: [emptyItem()],
});

const firstOfMonth = () => { const d = new Date(); d.setDate(1); return localDate(d); };
const fmtD = (d) => d
  ? new Date(String(d).length === 10 ? `${d}T00:00:00` : d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })
  : '—';
const errText = (e, fallback) => {
  const d = e?.response?.data;
  if (d?.problems?.length && typeof d.problems[0] === 'string') return `${d.error?.split(':')[0] || fallback}: ${d.problems.join('; ')}`;
  if (d?.problems?.length) return `${d.error} — ${d.problems.map(p => `${p.supplier}: ${p.reason}`).join('; ')}`;
  return d?.error || fallback;
};

const TabSuspense = ({ children }) => (
  <Suspense fallback={
    <div style={{ padding: 48, textAlign: 'center', color: '#6B3FDB', fontSize: 14 }}>
      Loading…
    </div>
  }>
    {children}
  </Suspense>
);

// ── Main component ────────────────────────────────────────────────────────────
export default function PaymentBatch() {
  // Roles are many-to-many and grants can be per user, so the gate is the
  // finance permission itself — not one role string read from localStorage,
  // which hid Approve/Process from a checker whose first role was another one.
  const { hasPermission } = useAuth();
  const canApprove = hasPermission('finance', 'approve');
  const canAdd     = hasPermission('finance', 'add');
  const canEdit    = hasPermission('finance', 'edit');
  const canDelete  = hasPermission('finance', 'delete');

  const initialTab = (() => {
    try {
      const t = new URLSearchParams(window.location.search).get('tab');
      return PAGE_TABS.some(p => p.key === t) ? t : 'batches';
    } catch { return 'batches'; }
  })();

  const [pageTab,          setPageTab]         = useState(initialTab);
  const [batches,          setBatches]         = useState([]);
  const [bankAccounts,     setBankAccounts]    = useState([]);
  const [payees,           setPayees]          = useState([]);
  const [billsBySupplier,  setBillsBySupplier] = useState({});
  const [kpis,             setKpis]            = useState(null);
  const [loading,          setLoading]         = useState(false);
  const [loadError,        setLoadError]       = useState('');
  const [drawer,           setDrawer]          = useState(null);   // 'create' | 'edit'
  const [editingId,        setEditingId]       = useState(null);
  const [viewBatch,        setViewBatch]       = useState(null);
  const [search,           setSearch]          = useState('');
  const [statusFilter,     setStatusFilter]    = useState('');
  const [dateFrom,         setDateFrom]        = useState(firstOfMonth);
  const [dateTo,           setDateTo]          = useState(today);
  const [toast,            setToast]           = useState(null);
  const [submitting,       setSubmitting]      = useState(false);
  const [actioningId,      setActioningId]     = useState(null);
  const [bankFileBatch,    setBankFileBatch]   = useState(null);
  const [bankFileFormat,   setBankFileFormat]  = useState('generic');
  const [downloading,      setDownloading]     = useState(false);
  const [rejecting,        setRejecting]       = useState(null);   // batch being rejected
  const [rejectReason,     setRejectReason]    = useState('');
  const [confirm,          setConfirm]         = useState(null);   // { batch, action }
  const abortRef = useRef(null);

  const [form, setForm] = useState(emptyForm);

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), type === 'error' ? 7000 : 3500);
  };

  // Keep ?tab= in the address bar, so a refresh or a shared link reopens the
  // same tab (the four old page URLs redirect here with ?tab= too).
  const switchTab = (key) => {
    setPageTab(key);
    try {
      const url = new URL(window.location.href);
      if (key === 'batches') url.searchParams.delete('tab'); else url.searchParams.set('tab', key);
      window.history.replaceState(window.history.state, '', url);
    } catch { /* ignore */ }
  };

  // ── load ──────────────────────────────────────────────────────────────────
  const load = useCallback(async () => {
    abortRef.current?.abort();
    const myCtrl = new AbortController();
    abortRef.current = myCtrl;
    const { signal } = myCtrl;
    const isStale = () => signal.aborted || abortRef.current !== myCtrl;
    setLoading(true);
    setLoadError('');
    try {
      const params = {};
      if (statusFilter) params.status = statusFilter;
      if (search)       params.search = search;
      if (dateFrom)     params.from   = dateFrom;
      if (dateTo)       params.to     = dateTo;

      const [batchRes, bankRes, payeeRes, kpiRes] = await Promise.allSettled([
        api.get('/finance/payment-batches', { params, signal }),
        // Only active accounts can pay — an inactive one was offered and then
        // refused at processing.
        api.get('/finance/bank-accounts', { params: { is_active: true }, signal }),
        // vendors.id — what the release and processing key on (not parties).
        api.get('/finance/payment-batches/payees', { signal }),
        api.get('/finance/payment-batches/summary', { signal }),
      ]);
      if (isStale()) return;

      if (batchRes.status === 'fulfilled') {
        const raw = batchRes.value.data?.rows || batchRes.value.data?.batches || batchRes.value.data || [];
        setBatches(Array.isArray(raw) ? raw : []);
      } else {
        setBatches([]);
        setLoadError(errText(batchRes.reason, 'Payment batches could not be loaded'));
      }
      setBankAccounts(bankRes.status === 'fulfilled' && Array.isArray(bankRes.value.data) ? bankRes.value.data : []);
      setPayees(payeeRes.status === 'fulfilled' && Array.isArray(payeeRes.value.data) ? payeeRes.value.data : []);
      setKpis(kpiRes.status === 'fulfilled' ? kpiRes.value.data : null);
    } finally { if (!isStale()) setLoading(false); }
  }, [statusFilter, search, dateFrom, dateTo]);

  useEffect(() => { if (pageTab === 'batches') load(); }, [load, pageTab]);

  // ── item helpers ───────────────────────────────────────────────────────────
  const loadBillsForSupplier = async (supplierId, force = false) => {
    if (!supplierId || (!force && billsBySupplier[supplierId] !== undefined)) return;
    try {
      const res = await api.get(`/finance/payment-batches/payees/${supplierId}/bills`, {
        params: editingId ? { except_batch: editingId } : {},
      });
      setBillsBySupplier(prev => ({ ...prev, [supplierId]: Array.isArray(res.data) ? res.data : [] }));
    } catch {
      setBillsBySupplier(prev => ({ ...prev, [supplierId]: [] }));
    }
  };

  const updateItem = (idx, field, val) => {
    setForm(f => ({
      ...f,
      items: f.items.map((it, i) => {
        if (i !== idx) return it;
        const upd = { ...it, [field]: val };
        if (field === 'supplier_id') {
          const sup = payees.find(s => String(s.id) === String(val));
          upd.supplier_name = sup?.name || '';
          upd.bill_id = ''; upd.bill_ref = ''; upd.amount = '';
          loadBillsForSupplier(val);
        }
        if (field === 'bill_id') {
          const bill = (billsBySupplier[it.supplier_id] || []).find(b => String(b.id) === String(val));
          upd.bill_ref = bill?.bill_number || '';
          // What is still free to pay on the bill — its balance less what other
          // open batches already hold against it.
          if (bill) upd.amount = String(bill.available);
        }
        return upd;
      }),
    }));
  };

  const addItem    = () => setForm(f => ({ ...f, items: [...f.items, { ...emptyItem(), method: f.payment_method_default }] }));
  const removeItem = (idx) => {
    if (form.items.length <= 1) return;
    setForm(f => ({ ...f, items: f.items.filter((_, i) => i !== idx) }));
  };

  const batchTotal = form.items.reduce((s, i) => s + (parseFloat(i.amount) || 0), 0);

  const applyDefaultMethod = (method) => {
    setForm(f => ({
      ...f,
      payment_method_default: method,
      items: f.items.map(it => ({ ...it, method })),
    }));
  };

  const validateBatchPayments = () => {
    for (const [n, it] of form.items.entries()) {
      const amt = parseFloat(it.amount) || 0;
      const who = it.supplier_name || `Line ${n + 1}`;
      if (!it.supplier_id) return `Line ${n + 1}: choose a supplier`;
      if (!(amt > 0)) return `${who}: enter an amount`;
      if (it.bill_id) {
        const bill = (billsBySupplier[it.supplier_id] || []).find(b => String(b.id) === String(it.bill_id));
        if (bill && amt > bill.available + 0.005) return `${who}: ${bill.bill_number} has only ${fmtFull(bill.available)} left to pay`;
      }
      if (it.method === 'rtgs' && amt < 200000) return `RTGS min ₹2,00,000. ${who} has ₹${amt.toFixed(0)}.`;
      if (it.method === 'imps' && amt > 500000) return `IMPS max ₹5,00,000. ${who} has ₹${amt.toFixed(0)}.`;
    }
    return null;
  };

  const resetForm = () => { setForm(emptyForm()); setEditingId(null); };
  const closeForm = () => { setDrawer(null); resetForm(); };

  // ── save (create or edit) ──────────────────────────────────────────────────
  const handleSubmit = async (submit) => {
    if (!form.bank_account_id) { showToast('Select the bank account this batch is paid from', 'error'); return; }
    const err = validateBatchPayments();
    if (err) { showToast(err, 'error'); return; }

    const body = {
      batch_date: form.batch_date,
      bank_account_id: form.bank_account_id,
      payment_method_default: form.payment_method_default,
      notes: form.notes,
      items: form.items.map(it => ({
        supplier_id: it.supplier_id, bill_id: it.bill_id || null,
        amount: parseFloat(it.amount), method: it.method,
        reference: it.reference, notes: it.notes,
      })),
    };
    setSubmitting(true);
    try {
      if (editingId) {
        await api.put(`/finance/payment-batches/${editingId}`, { ...body, submit });
      } else {
        await api.post('/finance/payment-batches', { ...body, status: submit ? 'pending_approval' : 'draft' });
      }
      showToast(submit ? 'Batch submitted for approval' : (editingId ? 'Batch saved' : 'Batch saved as draft'));
      closeForm();
      load();
    } catch (e) {
      showToast(errText(e, 'Failed to save batch'), 'error');
    } finally { setSubmitting(false); }
  };

  // ── open a draft / rejected batch for editing ─────────────────────────────
  const openEdit = async (batch) => {
    try {
      const { data } = await api.get(`/finance/payment-batches/${batch.id}`);
      const items = (data.items || []).map(it => ({
        supplier_id: it.supplier_id ? String(it.supplier_id) : '',
        supplier_name: it.supplier || it.supplier_name || '',
        bill_id: it.bill_id ? String(it.bill_id) : '',
        bill_ref: it.bill_ref || '',
        amount: String(it.amount ?? ''),
        method: it.payment_method || it.method || 'neft',
        reference: it.reference_number || '',
        notes: it.notes || '',
      }));
      setEditingId(data.id);
      setForm({
        batch_number: data.batch_number,
        batch_date: data.batch_date ? String(data.batch_date).slice(0, 10) : today(),
        bank_account_id: data.bank_account_id ? String(data.bank_account_id) : '',
        payment_method_default: data.payment_mode || 'neft',
        notes: data.notes || '',
        items: items.length ? items : [emptyItem()],
      });
      setBillsBySupplier({});
      setViewBatch(null);
      setDrawer('edit');
    } catch (e) {
      showToast(errText(e, 'Could not open the batch'), 'error');
    }
  };

  // Bills of the payees on an opened batch, fetched with the batch excluded
  // so its own lines do not count against what is free to pay.
  useEffect(() => {
    if (drawer !== 'edit') return;
    [...new Set(form.items.map(i => i.supplier_id).filter(Boolean))].forEach(id => loadBillsForSupplier(id, true));
  }, [drawer, editingId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── batch actions ──────────────────────────────────────────────────────────
  const handleAction = async (batch, action, body = {}) => {
    if (actioningId) return;
    setActioningId(batch.id);
    const msgs = {
      submit:  'Batch submitted for approval',
      approve: 'Batch approved — release the bank file next',
      process: 'Batch processed — payments posted to the ledger',
      reject:  'Batch rejected — sent back to the maker',
    };
    try {
      await api.post(`/finance/payment-batches/${batch.id}/${action}`, body);
      showToast(msgs[action], action === 'reject' ? 'error' : 'success');
      load();
      if (viewBatch?.id === batch.id) setViewBatch(null);
    } catch (e) {
      showToast(errText(e, `Failed to ${action} batch`), 'error');
    } finally { setActioningId(null); }
  };

  const deleteBatch = async (batch) => {
    try {
      await api.delete(`/finance/payment-batches/${batch.id}`);
      showToast(`${batch.batch_number} deleted`);
      if (viewBatch?.id === batch.id) setViewBatch(null);
      load();
    } catch (e) {
      showToast(errText(e, 'Could not delete the batch'), 'error');
    }
  };

  const confirmAction = () => {
    const c = confirm; setConfirm(null);
    if (!c) return;
    if (c.action === 'delete') deleteBatch(c.batch);
    else handleAction(c.batch, c.action);
  };

  const submitReject = () => {
    if (!rejectReason.trim()) { showToast('Give a reason so the maker knows what to fix', 'error'); return; }
    const b = rejecting; setRejecting(null);
    handleAction(b, 'reject', { reason: rejectReason.trim() });
    setRejectReason('');
  };

  // ── bank file (PC-02b-0 B-04): released once, then downloaded as stored ─────
  const releaseBankFile = async (batch, format) => {
    setDownloading(true);
    try {
      await api.post(`/finance/payment-batches/${batch.id}/release`, { format });
      showToast('Bank file released. Download it, then process the batch.', 'success');
      setBankFileBatch(null);
      setViewBatch(null);
      load();
    } catch (e) {
      showToast(errText(e, 'Release failed'), 'error');
    } finally { setDownloading(false); }
  };

  const downloadBankFile = async (batch) => {
    setDownloading(true);
    try {
      const res = await api.get(`/finance/payment-batches/${batch.id}/bank-file`, { responseType: 'blob' });
      const url = URL.createObjectURL(new Blob([res.data], { type: 'text/csv' }));
      const a   = Object.assign(document.createElement('a'), {
        href: url, download: batch.bank_file?.file_name || `batch-${batch.batch_number}.csv`,
      });
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      let msg = 'Download failed';
      try {
        const text   = e?.response?.data instanceof Blob ? await e.response.data.text() : null;
        const parsed = text ? JSON.parse(text) : null;
        if (parsed?.error) msg = parsed.error;
      } catch { /* ignore parse error */ }
      showToast(msg, 'error');
    } finally { setDownloading(false); }
  };

  // ── payment advice PDF (print window) ─────────────────────────────────────
  // Every value is escaped: names and notes are user text, and this HTML is
  // written into a same-origin window.
  const downloadPaymentAdvice = async (batch) => {
    try {
      const res  = await api.get(`/finance/payment-batches/${batch.id}`);
      const full = res.data;
      const items = full.items || [];
      const e = escapeHtml;
      const money = (n) => `₹${parseFloat(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
      const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>Payment Advice — ${e(full.batch_number)}</title>
<style>
  body{font-family:Arial,sans-serif;margin:0;padding:32px;color:#111;font-size:13px}
  .hd{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:24px}
  .brand{font-size:22px;font-weight:700;color:#6B3FDB}
  .title{font-size:18px;font-weight:700;margin:4px 0 2px}
  .sub{font-size:12px;color:#6b7280}
  .badge{display:inline-block;padding:2px 10px;border-radius:4px;font-size:11px;font-weight:600;background:#dcfce7;color:#16a34a}
  .meta{display:flex;gap:28px;margin-bottom:20px;background:#f9fafb;padding:14px 18px;border-radius:8px;flex-wrap:wrap}
  .meta-item label{display:block;font-size:10px;color:#6b7280;text-transform:uppercase;font-weight:600;margin-bottom:2px}
  .meta-item strong{font-size:14px;font-weight:700}
  table{width:100%;border-collapse:collapse;margin-top:16px}
  th{text-align:left;font-size:11px;color:#6b7280;text-transform:uppercase;font-weight:600;padding:8px 10px;border-bottom:2px solid #e5e7eb}
  td{padding:10px;border-bottom:1px solid #f3f4f6;font-size:13px}
  .r{text-align:right;font-variant-numeric:tabular-nums}
  tfoot td{font-weight:700;font-size:14px;padding-top:14px;border-top:2px solid #111;border-bottom:none}
  .footer{margin-top:28px;font-size:11px;color:#9ca3af;border-top:1px solid #e5e7eb;padding-top:10px}
  @media print{body{padding:16px}}
</style>
</head>
<body>
<div class="hd">
  <div>
    <div class="brand">Pulse ERP</div>
    <div class="title">Payment Advice</div>
    <div class="sub">Batch ${e(full.batch_number)} &middot; ${e(fmtD(full.batch_date))}</div>
  </div>
  <div style="text-align:right">
    <span class="badge">Processed</span><br>
    <span style="font-size:11px;color:#6b7280">Generated: ${e(fmtD(today()))}</span>
  </div>
</div>
<div class="meta">
  <div class="meta-item"><label>Total Amount</label><strong>${e(money(full.total_amount))}</strong></div>
  <div class="meta-item"><label>Payments</label><strong>${e(full.payment_count || items.length)}</strong></div>
  <div class="meta-item"><label>Bank Account</label><strong>${e(full.bank_account || '—')}</strong></div>
  <div class="meta-item"><label>Mode</label><strong>${e((full.payment_mode || '').toUpperCase() || '—')}</strong></div>
  ${full.notes ? `<div class="meta-item"><label>Notes</label><strong>${e(full.notes)}</strong></div>` : ''}
</div>
<table>
  <thead><tr>
    <th>#</th><th>Supplier / Payee</th><th>Bill Reference</th>
    <th>Method</th><th>UTR / Reference</th><th class="r">Amount (₹)</th>
  </tr></thead>
  <tbody>
    ${items.map((it, i) => `<tr>
      <td>${i + 1}</td>
      <td>${e(it.supplier || it.supplier_name || '—')}</td>
      <td>${e(it.bill_ref || '—')}</td>
      <td>${e((it.method || it.payment_method || '').toUpperCase() || '—')}</td>
      <td>${e(it.utr || it.reference_number || '—')}</td>
      <td class="r">${e(money(it.amount))}</td>
    </tr>`).join('')}
  </tbody>
  <tfoot><tr><td colspan="5">Total</td><td class="r">${e(money(full.total_amount))}</td></tr></tfoot>
</table>
<div class="footer">Computer-generated payment advice &mdash; Pulse ERP. Batch ${e(full.batch_number)} processed on ${e(fmtD(full.processed_at || full.batch_date))}.</div>
<script>window.onload=function(){window.print()}</script>
</body>
</html>`;
      const win = window.open('', '_blank', 'width=820,height=650');
      if (!win) { showToast('Allow pop-ups to download Payment Advice', 'error'); return; }
      win.document.write(html);
      win.document.close();
    } catch {
      showToast('Could not generate Payment Advice', 'error');
    }
  };

  // ── open view batch (fetches full detail with items) ───────────────────────
  const openViewBatch = async (batch) => {
    setViewBatch({ ...batch, items: null });
    try {
      const res = await api.get(`/finance/payment-batches/${batch.id}`);
      setViewBatch(res.data);
    } catch {
      setViewBatch(prev => ({ ...prev, items: [] }));
    }
  };

  // ── export batch list as CSV ───────────────────────────────────────────────
  const exportBatchList = () => {
    const header = ['Batch #', 'Date', 'Bank Account', 'Mode', 'Payments', 'Total Amount', 'Status', 'Rejection reason'].map(csvCell).join(',') + '\n';
    const body   = batches.map(b =>
      [b.batch_number, fmtD(b.batch_date), b.bank_account || '', (b.payment_mode || '').toUpperCase(),
       b.payment_count || 0, b.total_amount || 0, statusMeta(b.status).label, b.rejection_reason || ''].map(csvCell).join(',')
    ).join('\n');
    const a = Object.assign(document.createElement('a'), {
      href: URL.createObjectURL(new Blob([header + body], { type: 'text/csv' })),
      download: `payment-batches-${today()}.csv`,
    });
    a.click();
  };

  // The reference shown while creating is a preview; the server assigns the
  // real number on save.
  useEffect(() => {
    if (drawer !== 'create') return;
    api.get('/finance/next-payment-batch-ref')
      .then(res => setForm(f => ({ ...f, batch_number: res.data.reference })))
      .catch(() => setForm(f => ({ ...f, batch_number: '' })));
  }, [drawer]);

  const openCreate = () => {
    resetForm();
    setBillsBySupplier({});
    const primary = bankAccounts.find(b => b.is_primary) || (bankAccounts.length === 1 ? bankAccounts[0] : null);
    if (primary) setForm(f => ({ ...f, bank_account_id: String(primary.id) }));
    setDrawer('create');
  };

  // ── derived stats ──────────────────────────────────────────────────────────
  const stats = {
    totalProcessed:  kpis?.processed_ytd ?? 0,
    pendingApproval: kpis?.pending_approval ?? 0,
    approved:        kpis?.approved_ready ?? 0,
    draft:           kpis?.draft_count ?? 0,
    rejected:        kpis?.rejected_count ?? 0,
    pendingCount:    kpis?.pending_count ?? 0,
    approvedCount:   kpis?.approved_count ?? 0,
    processedCount:  kpis?.processed_ytd_count ?? 0,
  };

  const payeeOf = (id) => payees.find(p => String(p.id) === String(id));
  const isFormOpen = drawer === 'create' || drawer === 'edit';

  // ─────────────────────────────────────────────────────────────────────────
  return (
    /* This page is the PageShell — the tab strip is the frozen dock and every
       tab's content scrolls under it. The four sub-tabs are shell pages in
       their own right, so they mount `embedded`: a nested shell keeps its own
       negative gutters and sticky dock, which used to render 40px wider than
       the strip and freeze on top of it, covering the tabs and swallowing
       their clicks. */
    <PageShell className="pb-root" dock={
      <div className="pb-tabs" role="tablist">
        {PAGE_TABS.map(t => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={pageTab === t.key}
            className={`pb-tab${pageTab === t.key ? ' active' : ''}`}
            onClick={() => switchTab(t.key)}
          >{t.label}</button>
        ))}
      </div>
    }>

      {pageTab === 'bank'    && <TabSuspense><BankAccountsPanel     embedded /></TabSuspense>}
      {pageTab === 'pdc'     && <TabSuspense><PDCPanel              embedded /></TabSuspense>}
      {pageTab === 'forex'   && <TabSuspense><ForexPanel            embedded /></TabSuspense>}
      {pageTab === 'gateway' && <TabSuspense><PaymentGatewayPanel   embedded /></TabSuspense>}

      {/* ══════════════════════════════════════════════════════════════════════
          AP PAYMENT BATCHES TAB
      ══════════════════════════════════════════════════════════════════════ */}
      {pageTab === 'batches' && (
        <div>

          {toast && (
            <div className={`pb-toast pb-toast-${toast.type}`}>
              {toast.type === 'success' ? <CheckCircle size={14} /> : <AlertTriangle size={14} />}
              {toast.msg}
            </div>
          )}

          {/* Header */}
          <PageHero
            icon={Landmark}
            eyebrow="Finance"
            title="Payment Batches"
            subtitle="Bulk supplier payments — maker prepares, a second finance approver approves, the bank file is released once, then processing posts each payment to the ledger"
            actions={
              <>
                <button className="plh-cta plh-cta--ghost" onClick={exportBatchList} disabled={!batches.length}>
                  <Download size={14} /> Export CSV
                </button>
                {canAdd && (
                  <button className="plh-cta" onClick={openCreate}>
                    <Plus size={15} /> New Batch
                  </button>
                )}
              </>
            }
          />

          {/* KPI cards — whole company, not the filters below */}
          <div className="pb-stats">
            <div className="pb-stat">
              <div className="pb-stat-icon" style={{ background: '#dcfce7', color: '#16a34a' }}><CheckCircle size={17} /></div>
              <div>
                <span className="pb-stat-label">Processed (this FY)</span>
                <span className="pb-stat-val">{fmt(stats.totalProcessed)}</span>
                <span className="pb-stat-sub">{stats.processedCount} batch{stats.processedCount !== 1 ? 'es' : ''} since 1 Apr</span>
              </div>
            </div>
            <button type="button" className="pb-stat pb-stat-amber" onClick={() => setStatusFilter('pending_approval')} style={{ textAlign: 'left', cursor: 'pointer' }}>
              <div className="pb-stat-icon" style={{ background: '#ede9fe', color: '#6d28d9' }}><Clock size={17} /></div>
              <div>
                <span className="pb-stat-label">Pending Approval</span>
                <span className="pb-stat-val">{fmt(stats.pendingApproval)}</span>
                <span className="pb-stat-sub">{stats.pendingCount} batch{stats.pendingCount !== 1 ? 'es' : ''}</span>
              </div>
            </button>
            <button type="button" className="pb-stat pb-stat-blue" onClick={() => setStatusFilter('approved')} style={{ textAlign: 'left', cursor: 'pointer' }}>
              <div className="pb-stat-icon" style={{ background: '#dbeafe', color: '#1d4ed8' }}><Play size={17} /></div>
              <div>
                <span className="pb-stat-label">Approved — Ready</span>
                <span className="pb-stat-val">{fmt(stats.approved)}</span>
                <span className="pb-stat-sub">{stats.approvedCount} ready to release / process</span>
              </div>
            </button>
            <button type="button" className="pb-stat" onClick={() => setStatusFilter('draft')} style={{ textAlign: 'left', cursor: 'pointer' }}>
              <div className="pb-stat-icon" style={{ background: '#f3f4f6', color: '#6b7280' }}><FileText size={17} /></div>
              <div>
                <span className="pb-stat-label">Draft / Rejected</span>
                <span className="pb-stat-val">{stats.draft} / {stats.rejected}</span>
                <span className="pb-stat-sub">With the maker</span>
              </div>
            </button>
          </div>

          {/* Pending alert */}
          {stats.pendingCount > 0 && canApprove && (
            <div className="pb-alert-banner">
              <Clock size={14} />
              <span>
                <strong>{stats.pendingCount} batch{stats.pendingCount > 1 ? 'es' : ''}</strong>
                {' '}awaiting approval — {fmt(stats.pendingApproval)} pending authorization
              </span>
              <button className="pb-alert-btn" onClick={() => { setStatusFilter('pending_approval'); setDateFrom(''); setDateTo(''); }}>
                Review Now <ChevronRight size={12} />
              </button>
            </div>
          )}

          {/* Filters */}
          <div className="pb-filters" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div className="pb-search">
              <Search size={14} />
              <input placeholder="Search batch # or bank…"
                value={search} onChange={e => setSearch(e.target.value)} />
              {search && <button className="pb-clear" onClick={() => setSearch('')}><X size={12} /></button>}
            </div>

            {/* Date range (batch date) — blank means any date */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Calendar size={14} color="#6B3FDB" />
              <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} aria-label="From date"
                style={{ padding: '6px 8px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, background: '#fff' }} />
              <span style={{ color: '#9ca3af', fontSize: 12 }}>to</span>
              <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} aria-label="To date"
                style={{ padding: '6px 8px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, background: '#fff' }} />
              <button onClick={() => { setDateFrom(''); setDateTo(''); }} title="Show all dates"
                style={{ border: '1px solid #e5e7eb', background: '#fff', borderRadius: 6, cursor: 'pointer', color: '#6b7280', padding: '5px 8px', fontSize: 12 }}>
                All dates
              </button>
              {(dateFrom !== firstOfMonth() || dateTo !== today()) && (
                <button onClick={() => { setDateFrom(firstOfMonth()); setDateTo(today()); }}
                  title="Reset to current month"
                  style={{ border: 'none', background: 'none', cursor: 'pointer', color: '#9ca3af', padding: 2 }}>
                  <X size={12} />
                </button>
              )}
            </div>

            <div className="pb-filter-tabs">
              {[
                { value: '',                 label: 'All'       },
                { value: 'draft',            label: 'Draft'     },
                { value: 'pending_approval', label: 'Pending'   },
                { value: 'approved',         label: 'Approved'  },
                { value: 'processed',        label: 'Processed' },
                { value: 'rejected',         label: 'Rejected'  },
              ].map(s => (
                <button key={s.value}
                  className={`pb-filter-tab${statusFilter === s.value ? ' active' : ''}`}
                  onClick={() => setStatusFilter(s.value)}>
                  {s.label}
                </button>
              ))}
            </div>
          </div>

          {loadError && (
            <div className="pb-balance-warn" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={13} /><span>{loadError}</span>
            </div>
          )}

          {/* Batch cards */}
          {loading ? (
            <div className="pb-loading"><div className="pb-spinner" /><p>Loading batches…</p></div>
          ) : batches.length === 0 ? (
            <div className="pb-empty">
              <div style={{ fontSize: 40, color: '#d1d5db', lineHeight: 1 }}>⟳</div>
              <p>No payment batches {statusFilter || dateFrom || dateTo || search ? 'match these filters' : 'yet'}</p>
              {canAdd && (
                <button className="pb-btn-primary" onClick={openCreate}>
                  <Plus size={14} /> New Batch
                </button>
              )}
            </div>
          ) : (
            <div className="pb-cards">
              {batches.map((batch, i) => {
                const sm = statusMeta(batch.status);
                const editable = EDITABLE.includes(batch.status);
                return (
                  <div key={batch.id || i} className="pb-card">
                    <div className="pb-card-hd">
                      <div className="pb-card-left">
                        <button className="pb-batch-num" onClick={() => openViewBatch(batch)}>
                          {batch.batch_number}
                        </button>
                        <span className="pb-batch-date">{fmtD(batch.batch_date)}</span>
                      </div>
                      <span className="pb-status-badge" style={{ background: sm.bg, color: sm.color }}>
                        {sm.label}
                      </span>
                    </div>

                    <div className="pb-card-body">
                      <div className="pb-card-meta">
                        <div className="pb-card-meta-item">
                          <FileText size={12} />
                          <span>{batch.payment_count || 0} payment{Number(batch.payment_count) !== 1 ? 's' : ''}</span>
                        </div>
                        {batch.bank_account && (
                          <div className="pb-card-meta-item">
                            <span style={{ fontSize: 10, fontWeight: 600, padding: '1px 6px', background: '#f0f0f4', borderRadius: 4 }}>
                              {batch.bank_account}
                            </span>
                          </div>
                        )}
                        {batch.payment_mode && (
                          <span className="pb-method-pill">{batch.payment_mode.toUpperCase()}</span>
                        )}
                      </div>
                      <div className="pb-card-amount">{fmtFull(batch.total_amount)}</div>
                    </div>
                    {batch.status === 'rejected' && batch.rejection_reason && (
                      <div style={{ padding: '0 16px 8px', fontSize: 12, color: '#dc2626' }}>Rejected: {batch.rejection_reason}</div>
                    )}

                    <div className="pb-card-footer">
                      <button className="pb-card-view-btn" onClick={() => openViewBatch(batch)}>
                        View
                      </button>
                      <div className="pb-card-actions">
                        {editable && canEdit && (
                          <button className="pb-btn-outline" style={{ fontSize: 12, padding: '4px 10px' }}
                            onClick={() => openEdit(batch)} title="Edit this batch">
                            <Edit2 size={11} /> Edit
                          </button>
                        )}
                        {editable && canDelete && (
                          <button className="pb-btn-outline" style={{ fontSize: 12, padding: '4px 10px', color: '#dc2626' }}
                            onClick={() => setConfirm({ batch, action: 'delete' })} title="Delete this batch">
                            <Trash2 size={11} />
                          </button>
                        )}
                        {editable && canEdit && (
                          <button className="pb-action-submit" disabled={!!actioningId}
                            onClick={() => handleAction(batch, 'submit')}>
                            {actioningId === batch.id ? 'Submitting…' : (batch.status === 'rejected' ? 'Resubmit' : 'Submit for Approval')}
                          </button>
                        )}
                        {batch.status === 'pending_approval' && canApprove && (
                          <>
                            <button className="pb-action-approve" disabled={!!actioningId}
                              onClick={() => handleAction(batch, 'approve')}>
                              <ThumbsUp size={12} /> {actioningId === batch.id ? 'Approving…' : 'Approve'}
                            </button>
                            <button className="pb-action-reject" disabled={!!actioningId}
                              onClick={() => { setRejectReason(''); setRejecting(batch); }}>
                              <ThumbsDown size={12} /> Reject
                            </button>
                          </>
                        )}
                        {batch.status === 'approved' && canApprove && !batch.bank_file && (
                          <button className="pb-btn-outline" style={{ fontSize: 12, padding: '4px 10px' }}
                            onClick={() => setBankFileBatch(batch)}>
                            <FileText size={11} /> Release Bank File
                          </button>
                        )}
                        {batch.status === 'approved' && canApprove && batch.bank_file && (
                          <button className="pb-action-process" disabled={!!actioningId}
                            onClick={() => setConfirm({ batch, action: 'process' })}>
                            <Play size={12} /> {actioningId === batch.id ? 'Processing…' : 'Process'}
                          </button>
                        )}
                        {canApprove && batch.bank_file && (
                          <button className="pb-btn-outline" style={{ fontSize: 12, padding: '4px 10px' }} disabled={downloading}
                            onClick={() => downloadBankFile(batch)}>
                            <Download size={11} /> Bank File
                          </button>
                        )}
                        {batch.status === 'processed' && (
                          <button className="pb-btn-outline" style={{ fontSize: 12, padding: '4px 10px' }}
                            onClick={() => downloadPaymentAdvice(batch)}>
                            <FileText size={11} /> Advice
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* ── Confirm process / delete ─────────────────────────────────── */}
          <ConfirmDialog
            open={!!confirm}
            title={confirm?.action === 'delete' ? 'Delete batch' : 'Process payments'}
            message={confirm?.action === 'delete'
              ? `Delete ${confirm?.batch.batch_number}? Nothing has been paid for it; the batch and its lines are removed.`
              : `Process ${confirm?.batch.batch_number} for ${fmtFull(confirm?.batch.total_amount)}? Each line is recorded as a supplier payment, its bill is settled and the payment is posted Dr Accounts Payable / Cr Bank. Do this after the bank has accepted the released file.`}
            confirmLabel={confirm?.action === 'delete' ? 'Delete' : 'Process'}
            variant={confirm?.action === 'delete' ? 'danger' : 'warning'}
            onConfirm={confirmAction}
            onCancel={() => setConfirm(null)}
          />

          {/* ── Reject with reason ──────────────────────────────────────── */}
          {rejecting && (
            <div className="pb-overlay" onClick={() => setRejecting(null)}>
              <div style={{ background: '#fff', borderRadius: 14, width: 420, maxWidth: '95vw', padding: 24, boxShadow: '0 20px 50px rgba(0,0,0,.2)' }}
                onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Reject batch">
                <h3 style={{ margin: '0 0 4px', fontSize: 16, fontWeight: 700 }}>Reject {rejecting.batch_number}</h3>
                <p style={{ margin: '0 0 14px', fontSize: 13, color: '#6b7280' }}>
                  It goes back to the maker, who can edit and resubmit it. Say what needs to change.
                </p>
                <textarea rows={3} value={rejectReason} autoFocus onChange={e => setRejectReason(e.target.value)}
                  placeholder="e.g. Bill INV-221 is disputed — remove that line"
                  style={{ width: '100%', boxSizing: 'border-box', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13 }} />
                <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 14 }}>
                  <button className="pb-btn-outline" onClick={() => setRejecting(null)}>Cancel</button>
                  <button className="pb-full-reject" style={{ width: 'auto', padding: '8px 18px' }} onClick={submitReject}>
                    <ThumbsDown size={14} /> Reject
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── Bank File Format Picker ──────────────────────────────────── */}
          {bankFileBatch && (
            <div className="pb-overlay" onClick={() => setBankFileBatch(null)}>
              <div style={{
                background: '#fff', borderRadius: 14, width: 360, maxWidth: '95vw', padding: 28,
                boxShadow: '0 20px 50px rgba(0,0,0,.2)',
              }} onClick={e => e.stopPropagation()}>
                <h3 style={{ margin: '0 0 4px', fontSize: 16, fontWeight: 700 }}>Release Bank File</h3>
                <p style={{ margin: '0 0 20px', fontSize: 13, color: '#6b7280' }}>
                  {bankFileBatch.batch_number} · {fmtFull(bankFileBatch.total_amount)}
                </p>
                <label style={{ fontSize: 12, fontWeight: 600, color: '#374151', display: 'block', marginBottom: 8 }}>
                  Select bank format
                </label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 20 }}>
                  {BANK_FILE_FORMATS.map(f => (
                    <button key={f.value} onClick={() => setBankFileFormat(f.value)} style={{
                      padding: '6px 14px', borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: 'pointer',
                      border: bankFileFormat === f.value ? '2px solid #6B3FDB' : '1px solid #d1d5db',
                      background: bankFileFormat === f.value ? '#f5f3ff' : '#fff',
                      color: bankFileFormat === f.value ? '#6B3FDB' : '#374151',
                    }}>{f.label}</button>
                  ))}
                </div>
                <p style={{ fontSize: 11, color: '#9ca3af', marginBottom: 16 }}>
                  Every supplier needs a Finance-verified bank detail. The file is stored at release and cannot be changed or released again.
                </p>
                <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
                  <button onClick={() => setBankFileBatch(null)}
                    style={{ padding: '8px 18px', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer', fontSize: 13 }}>
                    Cancel
                  </button>
                  <button disabled={downloading}
                    onClick={() => releaseBankFile(bankFileBatch, bankFileFormat)}
                    style={{ padding: '8px 18px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
                    {downloading ? 'Releasing…' : 'Release file'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── View Batch dialog ────────────────────────────────────────── */}
          {viewBatch && !isFormOpen && (
            <div className="pb-overlay" onClick={() => setViewBatch(null)}>
              <div className="pb-drawer pb-drawer-wide" onClick={e => e.stopPropagation()}>
                <div className="pb-drawer-hd">
                  <div>
                    <h3 className="pb-drawer-title">{viewBatch.batch_number}</h3>
                    <div className="pb-drawer-meta">
                      <span className="pb-status-badge" style={{ background: statusMeta(viewBatch.status).bg, color: statusMeta(viewBatch.status).color }}>
                        {statusMeta(viewBatch.status).label}
                      </span>
                      <span className="pb-drawer-date">{fmtD(viewBatch.batch_date)}</span>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    {EDITABLE.includes(viewBatch.status) && canEdit && (
                      <button className="pb-btn-outline" onClick={() => openEdit(viewBatch)}>
                        <Edit2 size={13} /> Edit
                      </button>
                    )}
                    {viewBatch.status === 'approved' && canApprove && !viewBatch.bank_file && (
                      <button className="pb-btn-outline"
                        onClick={() => { setViewBatch(null); setBankFileBatch(viewBatch); }}>
                        <FileText size={13} /> Release Bank File
                      </button>
                    )}
                    {canApprove && viewBatch.bank_file && (
                      <button className="pb-btn-outline" disabled={downloading}
                        onClick={() => downloadBankFile(viewBatch)}>
                        <Download size={13} /> Bank File
                      </button>
                    )}
                    {viewBatch.status === 'processed' && (
                      <button className="pb-btn-outline"
                        onClick={() => downloadPaymentAdvice(viewBatch)}>
                        <FileText size={13} /> Payment Advice
                      </button>
                    )}
                    <button className="pb-icon-btn" onClick={() => setViewBatch(null)} aria-label="Close"><X size={16} /></button>
                  </div>
                </div>

                <div className="pb-view-body">
                  <div className="pb-view-strip">
                    <div className="pb-vs-item"><span>Total Amount</span><strong>{fmtFull(viewBatch.total_amount)}</strong></div>
                    <div className="pb-vs-item"><span>Payments</span><strong>{viewBatch.payment_count || 0}</strong></div>
                    <div className="pb-vs-item"><span>Bank Account</span><strong>{viewBatch.bank_account || '—'}</strong></div>
                    <div className="pb-vs-item"><span>Date</span><strong>{fmtD(viewBatch.batch_date)}</strong></div>
                    {viewBatch.payment_mode && (
                      <div className="pb-vs-item"><span>Mode</span><strong>{viewBatch.payment_mode.toUpperCase()}</strong></div>
                    )}
                  </div>

                  <div className="pb-workflow">
                    {[
                      { step: 'Created',   done: true },
                      { step: 'Submitted', done: ['pending_approval', 'approved', 'processed', 'rejected'].includes(viewBatch.status) },
                      { step: 'Approved',  done: ['approved', 'processed'].includes(viewBatch.status) },
                      { step: 'File released', done: !!viewBatch.bank_file },
                      { step: 'Processed', done: viewBatch.status === 'processed' },
                    ].map((w, i, arr) => (
                      <div key={i} className="pb-wf-step">
                        <div className={`pb-wf-dot ${w.done ? 'pb-wf-done' : ''}`}>
                          {w.done && <CheckCircle size={12} color="#fff" />}
                        </div>
                        <span className={`pb-wf-label ${w.done ? 'pb-wf-label-done' : ''}`}>{w.step}</span>
                        {i < arr.length - 1 && <div className={`pb-wf-line ${arr[i + 1].done ? 'pb-wf-line-done' : ''}`} />}
                      </div>
                    ))}
                  </div>

                  {viewBatch.notes && (
                    <div style={{ fontSize: 13, color: '#374151', background: '#f9fafb', borderRadius: 8, padding: '10px 14px' }}>
                      <strong>Notes:</strong> {viewBatch.notes}
                    </div>
                  )}

                  <div className="pb-view-items">
                    <h4>Payment Items</h4>
                    {viewBatch.items === null ? (
                      <p style={{ color: '#9ca3af', fontSize: 13 }}>Loading items…</p>
                    ) : (viewBatch.items || []).length === 0 ? (
                      <p style={{ color: '#9ca3af', fontSize: 13 }}>No items in this batch yet.</p>
                    ) : (
                      <table className="pb-items-table">
                        <thead>
                          <tr>
                            <th>Supplier</th><th>Bill Ref</th>
                            <th>Method</th><th>Reference</th>
                            <th className="pb-th-r">Amount</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(viewBatch.items || []).map((item, i) => (
                            <tr key={item.id || i}>
                              <td>
                                <div className="pb-item-sup-cell">
                                  <div className="pb-item-sup-av">
                                    {(item.supplier || item.supplier_name || 'S').charAt(0).toUpperCase()}
                                  </div>
                                  <span>{item.supplier || item.supplier_name || '—'}</span>
                                </div>
                              </td>
                              <td><span className="pb-bill-ref">{item.bill_ref || '—'}</span></td>
                              <td><span className="pb-method-badge">{(item.method || item.payment_method || 'neft').toUpperCase()}</span></td>
                              <td>{item.reference_number ? <span className="pb-utr">{item.reference_number}</span> : <span className="pb-utr-pending">—</span>}</td>
                              <td className="pb-th-r pb-item-amt">{fmtFull(item.amount)}</td>
                            </tr>
                          ))}
                        </tbody>
                        <tfoot>
                          <tr>
                            <td colSpan={4}><strong>Total</strong></td>
                            <td className="pb-th-r"><strong>{fmtFull(viewBatch.total_amount)}</strong></td>
                          </tr>
                        </tfoot>
                      </table>
                    )}
                  </div>

                  <div className="pb-view-actions">
                    {EDITABLE.includes(viewBatch.status) && canEdit && (
                      <button className="pb-full-submit" onClick={() => handleAction(viewBatch, 'submit')}>
                        {viewBatch.status === 'rejected' ? 'Resubmit for Approval' : 'Submit for Approval'}
                      </button>
                    )}
                    {viewBatch.status === 'pending_approval' && canApprove && (
                      <>
                        <button className="pb-full-approve" onClick={() => handleAction(viewBatch, 'approve')}>
                          <ThumbsUp size={14} /> Approve Batch
                        </button>
                        <button className="pb-full-reject" onClick={() => { setRejectReason(''); setRejecting(viewBatch); }}>
                          <ThumbsDown size={14} /> Reject
                        </button>
                      </>
                    )}
                    {viewBatch.status === 'approved' && canApprove && viewBatch.bank_file && (
                      <button className="pb-full-process" onClick={() => setConfirm({ batch: viewBatch, action: 'process' })}>
                        <Play size={14} /> Process Payments
                      </button>
                    )}
                    {viewBatch.status === 'processed' && (
                      <>
                        <div className="pb-processed-badge">
                          <CheckCircle size={16} color="#10b981" />
                          All payments processed and posted
                        </div>
                        <button className="pb-btn-outline" style={{ marginTop: 10 }}
                          onClick={() => downloadPaymentAdvice(viewBatch)}>
                          <FileText size={14} /> Download Payment Advice
                        </button>
                      </>
                    )}
                    {viewBatch.status === 'rejected' && (
                      <div style={{ background: '#fee2e2', color: '#dc2626', padding: '10px 16px', borderRadius: 8, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' }}>
                        <AlertCircle size={16} />
                        Batch rejected{viewBatch.rejection_reason ? ` — ${viewBatch.rejection_reason}` : ''}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ── Create / Edit Batch dialog ───────────────────────────────── */}
          {isFormOpen && (
            <div className="pb-overlay" onClick={closeForm}>
              <div className="pb-drawer" onClick={e => e.stopPropagation()}>
                <div className="pb-drawer-hd">
                  <div>
                    <h3>{drawer === 'edit' ? `Edit ${form.batch_number}` : 'New Payment Batch'}</h3>
                    <p className="pb-drawer-sub">Group several supplier payments from one bank account</p>
                  </div>
                  <button className="pb-icon-btn" onClick={closeForm} aria-label="Close"><X size={16} /></button>
                </div>

                <div className="pb-form-body">
                  <div className="pb-form-row">
                    <div className="pb-field">
                      <label>Batch Reference</label>
                      <input value={form.batch_number || ''} readOnly
                        style={{ background: '#f9fafb', color: '#6b7280' }}
                        title={drawer === 'edit' ? 'Assigned when the batch was created' : 'Preview — the number is assigned when you save'} />
                    </div>
                    <div className="pb-field">
                      <label>Payment Date *</label>
                      <input type="date" value={form.batch_date}
                        onChange={e => setForm(f => ({ ...f, batch_date: e.target.value }))} />
                    </div>
                  </div>

                  <div className="pb-field">
                    <label>Paying From (Bank Account) *</label>
                    <div className="pb-bank-cards">
                      {bankAccounts.length === 0 && (
                        <p style={{ color: '#9ca3af', fontSize: 13, padding: '12px 0' }}>
                          No active bank account — add one on the Bank Accounts tab.
                        </p>
                      )}
                      {bankAccounts.map(ba => (
                        <div key={ba.id} role="button" tabIndex={0}
                          className={`pb-bank-card ${form.bank_account_id === String(ba.id) ? 'pb-bank-selected' : ''}`}
                          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') setForm(f => ({ ...f, bank_account_id: String(ba.id) })); }}
                          onClick={() => setForm(f => ({ ...f, bank_account_id: String(ba.id) }))}>
                          <div className="pb-bank-icon"><Building2 size={16} /></div>
                          <div>
                            <p className="pb-bank-name">{ba.account_name}{ba.is_primary ? ' · Primary' : ''}</p>
                            <p className="pb-bank-num">••{(ba.account_number_last4 || ba.account_number || '').slice(-4)} · {ba.bank_name || ''}</p>
                            <p className="pb-bank-bal">Balance: {fmt(ba.current_balance)}{ba.balance_source === 'stored' ? ' (not linked to ledger)' : ''}</p>
                          </div>
                          {form.bank_account_id === String(ba.id) && (
                            <CheckCircle size={16} color="#6B3FDB" className="pb-bank-check" />
                          )}
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="pb-field">
                    <label>Default Payment Method</label>
                    <div className="pb-method-row">
                      {PAYMENT_METHODS.map(m => (
                        <button key={m.value} type="button"
                          className={`pb-method-btn ${form.payment_method_default === m.value ? 'active' : ''}`}
                          onClick={() => applyDefaultMethod(m.value)}>
                          <m.icon size={13} /> {m.label}
                        </button>
                      ))}
                    </div>
                    {form.payment_method_default === 'rtgs' && (
                      <p style={{ fontSize: 11, color: '#6d28d9', marginTop: 4 }}>⚠ RTGS minimum ₹2,00,000 per payment</p>
                    )}
                    {form.payment_method_default === 'imps' && (
                      <p style={{ fontSize: 11, color: '#6d28d9', marginTop: 4 }}>⚠ IMPS maximum ₹5,00,000 per payment</p>
                    )}
                  </div>

                  <div className="pb-items-section">
                    <div className="pb-items-hd">
                      <span>Payment Items ({form.items.length})</span>
                      <button type="button" className="pb-add-item" onClick={addItem}><Plus size={12} /> Add Payment</button>
                    </div>

                    {form.items.map((item, idx) => {
                      const payee = payeeOf(item.supplier_id);
                      const bills = billsBySupplier[item.supplier_id];
                      return (
                        <div key={idx} className="pb-item-row">
                          <div className="pb-item-num">{idx + 1}</div>
                          <div className="pb-item-fields">
                            <div className="pb-item-row-top">
                              <div className="pb-field pb-field-flex2">
                                <label>Supplier (vendor)</label>
                                <select value={item.supplier_id}
                                  onChange={e => updateItem(idx, 'supplier_id', e.target.value)}>
                                  <option value="">— Select Supplier —</option>
                                  {payees.map(s => (
                                    <option key={s.id} value={s.id}>
                                      {s.name}
                                      {s.outstanding > 0 ? ` (owed ${fmt(s.outstanding)})` : ''}
                                      {s.bank_verified ? '' : ' — no verified bank'}
                                    </option>
                                  ))}
                                </select>
                                {payee && !payee.bank_verified && (
                                  <span style={{ fontSize: 11, color: '#b45309', display: 'flex', gap: 4, alignItems: 'center', marginTop: 3 }}>
                                    <ShieldAlert size={11} /> No Finance-verified bank detail — the bank file cannot be released until Procurement adds one and Finance verifies it.
                                  </span>
                                )}
                              </div>
                              <div className="pb-field pb-field-flex2">
                                <label>Bill <span className="pb-opt">(optional — advance if blank)</span></label>
                                <select value={item.bill_id}
                                  onChange={e => updateItem(idx, 'bill_id', e.target.value)}
                                  disabled={!item.supplier_id}>
                                  <option value="">{item.supplier_id && bills && !bills.length ? '— No open bills —' : '— Select Bill —'}</option>
                                  {(bills || []).map(b => (
                                    <option key={b.id} value={b.id} disabled={b.available <= 0 && String(b.id) !== String(item.bill_id)}>
                                      {b.bill_number} — {fmt(b.available)} left{b.in_other_batches > 0 ? ` (${fmt(b.in_other_batches)} in another batch)` : ''}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div className="pb-field pb-field-flex1">
                                <label>Amount (₹)</label>
                                <input type="number" min="0" step="0.01"
                                  value={item.amount}
                                  onChange={e => updateItem(idx, 'amount', e.target.value)}
                                  placeholder="0.00" />
                              </div>
                            </div>
                            <div className="pb-item-row-bot">
                              <div className="pb-field pb-field-flex1">
                                <label>Method</label>
                                <select value={item.method}
                                  onChange={e => updateItem(idx, 'method', e.target.value)}>
                                  {PAYMENT_METHODS.map(m => (
                                    <option key={m.value} value={m.value}>{m.label}</option>
                                  ))}
                                </select>
                              </div>
                              <div className="pb-field pb-field-flex2">
                                <label>Reference <span className="pb-opt">(optional)</span></label>
                                <input value={item.reference}
                                  onChange={e => updateItem(idx, 'reference', e.target.value)}
                                  placeholder="Cheque #, UTR, UPI ID…" />
                              </div>
                              <div className="pb-field pb-field-flex2">
                                <label>Notes <span className="pb-opt">(optional)</span></label>
                                <input value={item.notes}
                                  onChange={e => updateItem(idx, 'notes', e.target.value)}
                                  placeholder="Note…" />
                              </div>
                            </div>
                          </div>
                          <button type="button" className="pb-remove-item" onClick={() => removeItem(idx)}
                            disabled={form.items.length <= 1} aria-label="Remove line"><X size={14} /></button>
                        </div>
                      );
                    })}

                    {payees.length === 0 && (
                      <p style={{ fontSize: 12, color: '#9ca3af' }}>No active vendors in this company — add suppliers in Procurement → Vendor Master.</p>
                    )}

                    <div className="pb-batch-total">
                      <span>Batch Total ({form.items.length} payment{form.items.length !== 1 ? 's' : ''})</span>
                      <strong>{fmtFull(batchTotal)}</strong>
                    </div>

                    {form.bank_account_id && (() => {
                      const ba  = bankAccounts.find(b => String(b.id) === String(form.bank_account_id));
                      const bal = parseFloat(ba?.current_balance || 0);
                      return ba && batchTotal > bal ? (
                        <div className="pb-balance-warn">
                          <AlertTriangle size={13} />
                          <span>Batch total {fmt(batchTotal)} exceeds bank balance {fmt(bal)}</span>
                        </div>
                      ) : ba ? (
                        <div className="pb-balance-ok">
                          <CheckCircle size={13} />
                          <span>Sufficient balance — Remaining: {fmt(bal - batchTotal)}</span>
                        </div>
                      ) : null;
                    })()}
                  </div>

                  <div className="pb-field">
                    <label>Batch Notes</label>
                    <textarea rows={2} value={form.notes}
                      onChange={e => setForm(f => ({ ...f, notes: e.target.value }))}
                      placeholder="Notes about this payment batch…" />
                  </div>

                  <div className="pb-form-footer">
                    <button type="button" className="pb-btn-outline" onClick={closeForm}>Cancel</button>
                    <button type="button" className="pb-btn-outline" onClick={() => handleSubmit(false)} disabled={submitting}>
                      {drawer === 'edit' ? 'Save' : 'Save Draft'}
                    </button>
                    <button type="button" className="pb-btn-primary" onClick={() => handleSubmit(true)} disabled={submitting}>
                      {submitting ? 'Saving…' : 'Save & Submit for Approval'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

        </div>
      )}{/* end batches tab */}

    </PageShell>
  );
}
