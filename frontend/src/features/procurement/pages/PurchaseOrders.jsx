import { useState, useEffect, useCallback, useRef } from 'react';
import { Plus, RefreshCw, X, ShoppingCart, FileText, CheckCircle, Send, Package, XCircle, Truck, AlertTriangle, Download, Printer, Mail, History, PenLine } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import api from '@/services/api/client';
import { Stat } from '@/components/pulse-ui';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import './PurchaseOrders.css';
import { PageHero, PageShell } from '@/components/pulse-ui';
import LinkedSignatures from '@/features/documents/components/LinkedSignatures';
import BudgetCheckNotice from '@/features/finance/components/BudgetCheckNotice';
import ListFilters, { useListFilters } from '../components/ListFilters';

const fmtFull = n =>
  `₹${parseFloat(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const calcLine = line => {
  const base = (parseFloat(line.quantity) || 0) * (parseFloat(line.unit_price) || 0);
  const gst  = base * (parseFloat(line.gst_rate) || 0) / 100;
  return { ...line, taxable_amount: base, gst_amount: gst, amount: base + gst };
};

const STATUS_COLOR = {
  draft:    { bg: '#f3f4f6', color: '#6b7280' },
  sent:     { bg: '#eef2ff', color: '#4338ca' },
  approved: { bg: '#dbeafe', color: '#1d4ed8' },
  partial:  { bg: '#ede9fe', color: '#5b21b6' },
  received: { bg: '#f0fdf4', color: '#15803d' },
  cancelled:{ bg: '#fef2f2', color: '#dc2626' },
};
const sc = s => STATUS_COLOR[(s || '').toLowerCase()] || STATUS_COLOR.draft;
const fmtD = d => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—';
// The API returns expected_delivery_date; this page used to read expected_date,
// so the Expected column was blank on every order.
const expectedOf = po => po?.expected_delivery_date || po?.expected_date || null;
const RECEIVABLE = new Set(['approved', 'sent', 'partial']);
const STATUS_FILTERS = ['draft', 'approved', 'sent', 'partial', 'received', 'cancelled'];


/**
 * Label for a component in the line-item picker.
 *
 * `/inventory/items` returns `item_name` and has no bare `name` property at
 * all, so reading `it.name` rendered EVERY option blank: the dropdown listed
 * the right number of components with nothing written on any of them, and the
 * chosen line stored `item_name: undefined`. The code was silently correct —
 * a missing key is not an error — which is why it survived.
 *
 * The code is included because two components routinely share a name and the
 * buyer has to be able to tell them apart before committing to an order.
 */
const itemLabel = it =>
  [it?.item_code, it?.item_name || it?.name].filter(Boolean).join(' — ')
  || `Item #${it?.id ?? '?'}`;

// freight_amount / ordering_charges: what bringing in and ordering THIS component
// costs on this order (owner, 14 Dec 26). Blank = not known, 0 = none. They feed
// total cost of ownership per component and are NOT part of the PO total.
const emptyLine = () => ({ item_id: '', item_name: '', quantity: 1, unit_price: '', gst_rate: 18, rate_contract_id: '', freight_amount: '', ordering_charges: '', taxable_amount: 0, gst_amount: 0, amount: 0 });
const chargeVal = v => (v === '' || v == null ? '' : String(parseFloat(v)));
const chargeNum = v => (v === '' || v == null ? null : Number(v));
const AMENDABLE = new Set(['approved', 'sent', 'partial']);
const MAILABLE = new Set(['approved', 'sent', 'partial', 'received']);
const STATUS_LABEL = s => (s ? s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' ') : '—');
const emptyForm = () => ({
  supplier_id: '', supplier_name: '', order_date: new Date().toISOString().slice(0, 10),
  expected_date: '', notes: '', lines: [emptyLine()],
  // Where the spend is charged. Both optional: an order can belong to a
  // project, to a cost centre, to both, or to neither.
  project_id: '', cost_center_id: '',
});

export default function PurchaseOrders() {
  const { readOnly } = usePageAccess();
  const [pos,       setPos]       = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [chargeTargets, setChargeTargets] = useState({ projects: [], cost_centres: [] });
  const [invItems,  setInvItems]  = useState([]);
  const [loading,   setLoading]   = useState(false);
  // ?q= pre-fills the search (Budget Management links an open PO here, 1 Dec 26).
  const [search]                 = useState(() => { try { return new URLSearchParams(window.location.search).get('q') || ''; } catch { return ''; } });
  const [drawer,   setDrawer]    = useState(null);   // null | 'create' | po-obj
  const [detail,    setDetail]    = useState(null);
  const [form,      setForm]      = useState(emptyForm());
  const [submitting,setSubmitting]= useState(false);
  const [toast,     setToast]     = useState(null);
  const [editingId, setEditingId] = useState(null);   // set while the form edits a draft
  const [stats,     setStats]     = useState(null);
  const [busyId,    setBusyId]    = useState(null);
  const [contracts, setContracts] = useState({});      // item_id → active rate contract for the chosen supplier
  const [preview,   setPreview]   = useState(null);    // { url, title, filename }
  const [revisions, setRevisions] = useState(null);
  const [amend,     setAmend]     = useState(null);    // amend form
  const previewFrame = useRef(null);
  const navigate = useNavigate();

  const isMounted = useRef(true);
  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);

  // ?new=1&vendor=<id> opens a new PO with that supplier picked (Vendor 360 →
  // "Create PO", 14 Dec 26). Waits for the supplier list so the name fills in;
  // runs once, then strips the params so a reload does not reopen the form.
  const prefillDone = useRef(false);
  useEffect(() => {
    if (prefillDone.current || readOnly || !suppliers.length) return;
    const sp = new URLSearchParams(window.location.search);
    if (sp.get('new') !== '1') return;
    prefillDone.current = true;
    const sup = suppliers.find(s => String(s.id) === String(sp.get('vendor') || ''));
    setForm({ ...emptyForm(), ...(sup ? { supplier_id: String(sup.id), supplier_name: sup.name || '' } : {}) });
    setEditingId(null);
    setDrawer('create');
    ['new', 'vendor'].forEach(k => sp.delete(k));
    const qs = sp.toString();
    window.history.replaceState(window.history.state, '', window.location.pathname + (qs ? `?${qs}` : ''));
  }, [suppliers, readOnly]);

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3000);
  };

  const load = useCallback(async () => {
    setLoading(true);
    api.get('/procurement/purchase-orders/stats')
      .then(r => { if (isMounted.current) setStats(r.data || null); })
      .catch(() => {});
    const [posRes, suppRes, itemsRes, chargeRes] = await Promise.allSettled([
      api.get('/procurement/purchase-orders'),
      api.get('/procurement/vendors'),
      api.get('/inventory/items'),
      api.get('/procurement/charge-targets'),
    ]);
    if (!isMounted.current) return;
    const rawPos  = posRes.status  === 'fulfilled' ? (posRes.value.data.orders || posRes.value.data) : [];
    setPos(Array.isArray(rawPos) ? rawPos : []);

    const rawSupp = suppRes.status === 'fulfilled' ? (suppRes.value.data.vendors || suppRes.value.data.suppliers || suppRes.value.data) : [];
    setSuppliers(Array.isArray(rawSupp) ? rawSupp : []);

    const rawItems= itemsRes.status=== 'fulfilled' ? (itemsRes.value.data.items || itemsRes.value.data) : [];
    setInvItems(Array.isArray(rawItems) ? rawItems : []);

    // Empty arrays rather than undefined on failure, so the two selectors render
    // as "Not project work" / "No cost centre" instead of throwing on .map.
    const charge = chargeRes.status === 'fulfilled' ? chargeRes.value.data : null;
    setChargeTargets({
      projects:     Array.isArray(charge?.projects)     ? charge.projects     : [],
      cost_centres: Array.isArray(charge?.cost_centres) ? charge.cost_centres : [],
    });

    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const openDetail = async po => {
    try {
      const r = await api.get(`/procurement/purchase-orders/${po.id}`);
      if (!isMounted.current) return;
      setDetail(r.data.order || r.data);
    } catch { if (!isMounted.current) return; setDetail(po); }
    setDrawer('detail');
    setRevisions(null);
    api.get(`/procurement/purchase-orders/${po.id}/revisions`)
      .then(r => { if (isMounted.current) setRevisions(r.data || null); })
      .catch(() => { if (isMounted.current) setRevisions(null); });
  };

  // ── Print / preview / download / e-mail ────────────────────────────────
  const fetchPdf = async (path) => {
    const r = await api.get(path, { responseType: 'blob' });
    return URL.createObjectURL(new Blob([r.data], { type: 'application/pdf' }));
  };
  const openPreview = async (po, rev) => {
    try {
      const path = rev ? `/procurement/purchase-orders/${po.id}/revisions/${rev}/pdf` : `/procurement/purchase-orders/${po.id}/pdf`;
      const url = await fetchPdf(path);
      if (!isMounted.current) return;
      setPreview({ url, title: rev ? `${po.po_number} — before revision ${rev}` : po.po_number, filename: `${po.po_number}${rev ? `-before-rev${rev}` : ''}.pdf` });
    } catch (e) { showToast(e.response?.status === 404 ? 'Order not found' : 'Could not build the PDF', 'error'); }
  };
  const closePreview = () => { if (preview?.url) URL.revokeObjectURL(preview.url); setPreview(null); };
  const printPreview = () => { try { previewFrame.current?.contentWindow?.print(); } catch { window.open(preview.url, '_blank'); } };
  const downloadPdf = async (po) => {
    try {
      const url = await fetchPdf(`/procurement/purchase-orders/${po.id}/pdf`);
      const a = Object.assign(document.createElement('a'), { href: url, download: `${po.po_number}.pdf` });
      a.click(); setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch { showToast('Could not download the PDF', 'error'); }
  };
  const emailVendor = async (po) => {
    const to = window.prompt(`E-mail ${po.po_number} to the vendor at:`, po.supplier_email || '');
    if (to === null) return;
    setBusyId(po.id);
    try {
      await api.post(`/procurement/purchase-orders/${po.id}/email`, to.trim() ? { to: to.trim() } : {});
      showToast(`${po.po_number} e-mailed to ${to.trim() || 'the vendor'}`);
    } catch (e) { showToast(e.response?.data?.error || 'E-mail failed', 'error'); }
    finally { if (isMounted.current) setBusyId(null); }
  };

  // ── Amend an issued order ──────────────────────────────────────────────
  const openAmend = po => {
    setAmend({
      po,
      reason: '', email_vendor: true,
      expected_delivery_date: (expectedOf(po) || '').slice(0, 10),
      terms_conditions: po.terms_conditions || '', notes: po.notes || '',
      items: (po.items || po.lines || []).map(l => ({
        id: l.id, item_id: l.item_id ? String(l.item_id) : '', item_label: [l.item_code, l.item_name].filter(Boolean).join(' — '),
        quantity: parseFloat(l.quantity) || 0, rate: l.rate ?? l.unit_price ?? '', tax_rate: parseFloat(l.tax_rate ?? l.gst_rate ?? 0) || 0,
        received: parseFloat(l.received_quantity) || 0, rate_contract_id: l.rate_contract_id || '', contract_number: l.contract_number || '',
        freight_amount: chargeVal(l.freight_amount), ordering_charges: chargeVal(l.ordering_charges),
      })),
    });
  };
  const setAmendLine = (i, k, v) => setAmend(a => ({ ...a, items: a.items.map((l, j) => (j === i ? { ...l, [k]: v } : l)) }));
  const amendTotal = amend ? amend.items.reduce((t, l) => {
    const base = (parseFloat(l.quantity) || 0) * (parseFloat(l.rate) || 0);
    return t + base + base * (parseFloat(l.tax_rate) || 0) / 100;
  }, 0) : 0;
  const saveAmend = async () => {
    if ((amend.reason || '').trim().length < 5) return showToast('Say why the order is being amended (at least 5 characters)', 'error');
    if (amend.items.some(l => !l.item_id)) return showToast('Pick an item on every line', 'error');
    const short = amend.items.find(l => l.id && (parseFloat(l.quantity) || 0) < l.received);
    if (short) return showToast(`${short.item_label || 'A line'}: ${short.received} already received — the quantity cannot go below that`, 'error');
    setSubmitting(true);
    try {
      const { data } = await api.post(`/procurement/purchase-orders/${amend.po.id}/amend`, {
        reason: amend.reason.trim(), email_vendor: amend.email_vendor,
        expected_delivery_date: amend.expected_delivery_date || null,
        terms_conditions: amend.terms_conditions, notes: amend.notes,
        items: amend.items.map(l => ({ id: l.id, item_id: Number(l.item_id), quantity: Number(l.quantity), rate: Number(l.rate), tax_rate: Number(l.tax_rate), rate_contract_id: l.rate_contract_id || null, freight_amount: chargeNum(l.freight_amount), ordering_charges: chargeNum(l.ordering_charges) })),
      });
      if (!isMounted.current) return;
      showToast(`${amend.po.po_number} amended — revision ${data.revision_no}${data.emailed ? ', vendor e-mailed' : ''}`);
      const po = amend.po;
      setAmend(null);
      load();
      openDetail(po);
    } catch (e) { showToast(e.response?.data?.error || 'Amendment failed', 'error'); }
    finally { if (isMounted.current) setSubmitting(false); }
  };

  const updateLine = (idx, field, value) => {
    setForm(f => {
      const lines = f.lines.map((l, i) => i === idx ? calcLine({ ...l, [field]: value }) : l);
      return { ...f, lines };
    });
  };

  // Active rate contracts for this supplier — offered on each line; a line that
  // uses one is priced from it (the server enforces the rate and the cap).
  const lineItemKey = form.lines.map(l => l.item_id).filter(Boolean).join(',');
  useEffect(() => {
    if (drawer !== 'create' || !form.supplier_id || !lineItemKey) { setContracts({}); return; }
    api.get('/procurement/rate-contracts/lookup', { params: { vendor_id: form.supplier_id, item_ids: lineItemKey } })
      .then(r => {
        if (!isMounted.current) return;
        const map = {};
        (Array.isArray(r.data) ? r.data : []).forEach(c => { if (!map[c.item_id]) map[c.item_id] = c; });
        setContracts(map);
      })
      .catch(() => { if (isMounted.current) setContracts({}); });
  }, [drawer, form.supplier_id, lineItemKey]);
  const applyContract = (idx, c) => setForm(f => ({
    ...f, lines: f.lines.map((l, i) => (i === idx ? calcLine({ ...l, unit_price: c.rate, gst_rate: Number(c.tax_rate ?? l.gst_rate), rate_contract_id: c.id }) : l)),
  }));
  const dropContract = idx => updateLine(idx, 'rate_contract_id', '');

  const addLine = () => setForm(f => ({ ...f, lines: [...f.lines, emptyLine()] }));
  const removeLine = idx => setForm(f => ({ ...f, lines: f.lines.filter((_, i) => i !== idx) }));

  const totals = form.lines.reduce((acc, l) => ({
    taxable: acc.taxable + (l.taxable_amount || 0),
    gst:     acc.gst     + (l.gst_amount || 0),
    total:   acc.total   + (l.amount || 0),
    charges: acc.charges + (parseFloat(l.freight_amount) || 0) + (parseFloat(l.ordering_charges) || 0),
  }), { taxable: 0, gst: 0, total: 0, charges: 0 });

  // ── Total cost of ownership advisory ────────────────────────────────────
  // A PO typed straight into this form has one vendor and no competition, so
  // nothing here could ever tell the buyer that another approved source costs
  // less to own. This asks the server, while the drawer is still open and the
  // decision is still reversible. Advisory only — it never blocks the save.
  const [tcoAdvice, setTcoAdvice] = useState(null);
  const [tcoBusy,   setTcoBusy]   = useState(false);
  const adviceReq = useRef(0);

  const costedLines = form.lines.filter(l => l.item_id && (parseFloat(l.quantity) || 0) > 0);
  // Serialised so the effect fires on a real change to what is being bought,
  // not on every keystroke elsewhere in the drawer.
  const adviceKey = drawer === 'create' && form.supplier_id
    ? JSON.stringify([form.supplier_id, costedLines.map(l => [l.item_id, l.quantity, l.unit_price])])
    : '';

  useEffect(() => {
    if (!adviceKey) { setTcoAdvice(null); return; }
    const seq = ++adviceReq.current;
    const t = setTimeout(async () => {
      setTcoBusy(true);
      try {
        const { data } = await api.post('/procurement/tco/advisory', {
          vendor_id: form.supplier_id,
          lines: costedLines.map(l => ({
            item_id: l.item_id, quantity: l.quantity, rate: l.unit_price,
          })),
        });
        // A superseded response must not overwrite a newer one — the buyer edits
        // faster than the round-trip.
        if (isMounted.current && seq === adviceReq.current) setTcoAdvice(data);
      } catch {
        if (isMounted.current && seq === adviceReq.current) setTcoAdvice(null);
      } finally {
        if (isMounted.current && seq === adviceReq.current) setTcoBusy(false);
      }
    }, 450);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adviceKey]);

  const handleCreate = async () => {
    if (!form.supplier_id) return showToast('Select a supplier', 'error');
    if (form.lines.some(l => !l.item_id)) return showToast('Pick an item on every line', 'error');
    setSubmitting(true);
    try {
      if (editingId) {
        await api.put(`/procurement/purchase-orders/${editingId}`, { ...form, total_amount: totals.total });
        showToast('Purchase order updated');
      } else {
        await api.post('/procurement/purchase-orders', { ...form, total_amount: totals.total });
        showToast('Purchase order created as a draft — approve it, then send it to the supplier');
      }
      if (!isMounted.current) return;
      setDrawer(null);
      setEditingId(null);
      setForm(emptyForm());
      load();
    } catch (e) {
      if (!isMounted.current) return;
      showToast(e.response?.data?.error || 'Failed to save PO', 'error');
    } finally { if (isMounted.current) setSubmitting(false); }
  };

  // Edit a draft — the form is the create form, pre-filled.
  const openEdit = po => {
    setForm({
      supplier_id: String(po.supplier_id || ''), supplier_name: po.supplier_name || '',
      order_date: (po.order_date || '').slice(0, 10), expected_date: (expectedOf(po) || '').slice(0, 10),
      notes: po.notes || '', project_id: po.project_id ? String(po.project_id) : '',
      cost_center_id: po.cost_center_id ? String(po.cost_center_id) : '',
      lines: (po.items?.length ? po.items : [emptyLine()]).map(l => calcLine({
        item_id: l.item_id ? String(l.item_id) : '', item_name: l.item_name || '',
        quantity: parseFloat(l.quantity) || 1, unit_price: l.rate ?? l.unit_price ?? '',
        gst_rate: parseFloat(l.tax_rate ?? l.gst_rate ?? 18) || 0,
        rate_contract_id: l.rate_contract_id || '',
        freight_amount: chargeVal(l.freight_amount), ordering_charges: chargeVal(l.ordering_charges),
      })),
    });
    setEditingId(po.id);
    setDetail(null);
    setDrawer('create');
  };

  // Workflow (approve → send) — was split onto the separate PO Management page.
  const runAction = async (po, endpoint, label) => {
    if (busyId) return;
    if (endpoint === 'cancel' && !window.confirm(`Cancel ${po.po_number}? This cannot be undone.`)) return;
    setBusyId(po.id);
    try {
      await api.patch(`/procurement/purchase-orders/${po.id}/${endpoint}`);
      if (!isMounted.current) return;
      showToast(`${po.po_number} ${label}`);
      setDrawer(null); setDetail(null);
      load();
    } catch (e) {
      if (!isMounted.current) return;
      showToast(e.response?.data?.error || 'Update failed', 'error');
    } finally { if (isMounted.current) setBusyId(null); }
  };

  // Goods are received only through a GRN, which posts the stock. These
  // buttons used to set status='received' directly — no GRN, no stock, nothing
  // for the 3-way match to match.
  const handleReceive = () => navigate('/GoodsReceipt');

  const exportCSV = async () => {
    try {
      const r = await api.get('/procurement/purchase-orders/export', { params: f.sel.status ? { status: f.sel.status } : {}, responseType: 'blob' });
      const url = URL.createObjectURL(new Blob([r.data], { type: 'text/csv' }));
      const a = Object.assign(document.createElement('a'), { href: url, download: `purchase-orders-${new Date().toISOString().slice(0, 10)}.csv` });
      a.click();
      URL.revokeObjectURL(url);
    } catch { showToast('Export failed', 'error'); }
  };

  const actionButtons = (po, big = false) => {
    if (readOnly) return null;
    const cls = big ? 'po-btn-primary' : 'po-recv-btn';
    const ghost = big ? 'po-btn-outline' : 'po-recv-btn';
    const s = (po.status || '').toLowerCase();
    return (
      <>
        {s === 'draft' && big && <button className={ghost} onClick={() => openEdit(po)}>Edit</button>}
        {s === 'draft' && <button className={cls} disabled={busyId === po.id} onClick={() => runAction(po, 'approve', 'approved')}>Approve</button>}
        {s === 'approved' && <button className={cls} disabled={busyId === po.id} onClick={() => runAction(po, 'send', 'sent to supplier')}>Send to Supplier</button>}
        {RECEIVABLE.has(s) && <button className={ghost} onClick={handleReceive}>Receive (GRN)</button>}
        {AMENDABLE.has(s) && big && <button className={ghost} onClick={() => openAmend(po)}><PenLine size={13} /> Amend</button>}
        {(s === 'draft' || s === 'approved' || s === 'sent') && big && (
          <button className={ghost} disabled={busyId === po.id} onClick={() => runAction(po, 'cancel', 'cancelled')}>Cancel PO</button>
        )}
      </>
    );
  };

  const f = useListFilters(pos, {
    search: p => [p.po_number, p.supplier_name, p.notes],
    selects: [
      { key: 'status', label: 'Status', plural: 'statuses', get: p => (p.status || '').toLowerCase(), labelOf: STATUS_LABEL,
        options: STATUS_FILTERS.map(v => ({ value: v, label: STATUS_LABEL(v) })) },
      { key: 'supplier', label: 'Supplier', get: p => p.supplier_name || '' },
      { key: 'amended', label: 'Amended', plural: 'orders', get: p => (Number(p.revision_no) > 0 ? 'yes' : 'no'),
        options: [{ value: 'yes', label: 'Amended only' }, { value: 'no', label: 'Never amended' }] },
    ],
    date: p => p.order_date,
  });
  // ?q= from Budget Management pre-fills the search once.
  useEffect(() => { if (search) f.setQ(search); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const displayed = f.rows;
  const setFStatus = v => f.setSel('status', v);

  return (
    <PageShell dock={
      <PageHero
        icon={ShoppingCart}
        eyebrow="Procurement"
        title="Purchase Orders"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={load}><RefreshCw size={14} /></button>
          <button className="plh-cta plh-cta--ghost" onClick={exportCSV}><Download size={14} /> Export</button>
          {!readOnly && (
            <button className="plh-cta" onClick={() => { setForm(emptyForm()); setEditingId(null); setDrawer('create'); }}>
              <Plus size={14} /> New PO
            </button>
          )}
        </>}
      />
    }>

      {toast && <div className={`po-toast po-toast-${toast.type}`}>{toast.msg}</div>}

      {readOnly && <ReadOnlyBanner />}

      {/* Status strip — moved here from the retired PO Management page. */}
      {stats && (
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
          <Stat icon={ShoppingCart}  label="Total POs" value={stats.total ?? 0}     onClick={() => setFStatus('')} />
          <Stat icon={FileText}      label="Draft"     value={stats.draft ?? 0}     onClick={() => setFStatus('draft')} />
          <Stat icon={CheckCircle}   label="Approved"  value={stats.approved ?? 0}  onClick={() => setFStatus('approved')} />
          <Stat icon={Send}          label="Sent"      value={stats.pending ?? 0}   onClick={() => setFStatus('sent')} />
          <Stat icon={Truck}         label="Partial"   value={stats.partial ?? 0}   onClick={() => setFStatus('partial')} />
          <Stat icon={Package}       label="Received"  value={stats.received ?? 0}  onClick={() => setFStatus('received')} />
          <Stat icon={XCircle}       label="Cancelled" value={stats.cancelled ?? 0} onClick={() => setFStatus('cancelled')} />
          <Stat icon={AlertTriangle} label="Follow-up (7 days)" value={stats.follow_up ?? 0} />
        </div>
      )}

      <ListFilters f={f} placeholder="Search PO number, supplier, notes…" />

      {/* table */}
      {loading ? (
        <div className="po-loading"><div className="po-spinner" /></div>
      ) : displayed.length === 0 ? (
        <div className="po-empty">
          <ShoppingCart size={40} color="#d1d5db" />
          <p>No purchase orders found</p>
        </div>
      ) : (
        <div className="po-table-wrap">
          <table className="po-table">
            <thead>
              <tr>
                <th>PO #</th><th>Supplier</th><th>Order Date</th>
                <th>Expected</th><th>Amount</th><th>Status</th><th></th>
              </tr>
            </thead>
            <tbody>
              {displayed.map(po => {
                const c = sc(po.status);
                return (
                  <tr key={po.id} className="po-row" onClick={() => openDetail(po)}>
                    <td className="po-mono">{po.po_number}{Number(po.revision_no) > 0 && <span title={`Amended — revision ${po.revision_no}`} style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, color: '#5b21b6', background: '#ede9fe', borderRadius: 8, padding: '1px 6px' }}>Rev {po.revision_no}</span>}</td>
                    <td className="po-supplier">{po.supplier_name || <span style={{ color: '#b45309' }}>No supplier</span>}</td>
                    <td>{fmtD(po.order_date)}</td>
                    <td>{fmtD(expectedOf(po))}</td>
                    <td className="po-amount">{fmtFull(po.total_amount)}</td>
                    <td><span className="po-badge" style={{ background: c.bg, color: c.color }}>{po.status}</span></td>
                    <td onClick={e => e.stopPropagation()} style={{ whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'flex', gap: 6 }}>{actionButtons(po)}</div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Create PO Drawer ── */}
      {drawer === 'create' && (
        <div className="po-overlay" onClick={() => setDrawer(null)}>
          <div className="po-drawer po-drawer-wide" onClick={e => e.stopPropagation()}>
            <div className="po-drawer-hd">
              <h3>{editingId ? 'Edit Draft Purchase Order' : 'New Purchase Order'}</h3>
              <button className="po-icon-btn" onClick={() => setDrawer(null)}><X size={16} /></button>
            </div>
            <div className="po-drawer-body">
              {/* supplier + dates */}
              <div className="po-row2">
                <div className="po-field">
                  <label>Supplier *</label>
                  <select value={form.supplier_id}
                    onChange={e => {
                      const sup = suppliers.find(s => String(s.id) === e.target.value);
                      setForm(f => ({ ...f, supplier_id: e.target.value, supplier_name: sup?.name || '' }));
                    }}>
                    <option value="">Select supplier…</option>
                    {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
                <div className="po-field">
                  <label>Order Date</label>
                  <input type="date" value={form.order_date} onChange={e => setForm(f => ({ ...f, order_date: e.target.value }))} />
                </div>
              </div>
              {/* Where the spend is charged. purchase_orders carried project_id
                  with no screen offering it, and no cost centre at all, so an
                  order could only be attributed by calling the API directly. */}
              <div className="po-row2">
                <div className="po-field">
                  <label>Project</label>
                  <select value={form.project_id}
                    onChange={e => setForm(f => ({ ...f, project_id: e.target.value }))}>
                    <option value="">Not project work</option>
                    {chargeTargets.projects.map(p => (
                      <option key={p.id} value={p.id}>{p.code ? `${p.code} — ${p.name}` : p.name}</option>
                    ))}
                  </select>
                </div>
                <div className="po-field">
                  <label>Cost Centre</label>
                  <select value={form.cost_center_id}
                    onChange={e => setForm(f => ({ ...f, cost_center_id: e.target.value }))}>
                    <option value="">No cost centre</option>
                    {chargeTargets.cost_centres.map(c => (
                      <option key={c.id} value={c.id}>{c.code ? `${c.code} — ${c.name}` : c.name}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="po-row2">
                <div className="po-field">
                  <label>Expected Delivery</label>
                  <input type="date" value={form.expected_date} onChange={e => setForm(f => ({ ...f, expected_date: e.target.value }))} />
                </div>
                <div className="po-field">
                  <label>Notes</label>
                  <input value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} placeholder="Optional" />
                </div>
              </div>

              {/* line items */}
              <div className="po-lines-hd">
                <span>Line Items</span>
                <button className="po-add-line-btn" onClick={addLine}><Plus size={13} /> Add Line</button>
              </div>
              <div className="po-lines-wrap">
                <table className="po-lines-table">
                  <thead>
                    <tr>
                      <th>Item</th><th>Qty</th><th>Rate (₹)</th><th>GST %</th>
                      <th title="Freight paid to bring this component in on this order. Leave blank if not known; 0 if none">Freight (₹)</th>
                      <th title="Cost of placing the order for this component — packing & forwarding, handling, courier, order fee. Leave blank if not known; 0 if none">Ordering (₹)</th>
                      <th>Taxable</th><th>GST Amt</th><th>Total</th><th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {form.lines.map((line, idx) => (
                      <tr key={idx}>
                        <td>
                          <select value={line.item_id}
                            onChange={e => {
                              const it = invItems.find(i => String(i.id) === e.target.value);
                              updateLine(idx, 'item_id', e.target.value);
                              if (it) updateLine(idx, 'item_name', itemLabel(it));
                            }}
                            style={{ width: 150, padding: '4px 6px', border: '1px solid #e5e7eb', borderRadius: 6, fontSize: 12 }}>
                            <option value="">Select…</option>
                            {invItems.map(it => <option key={it.id} value={it.id}>{itemLabel(it)}</option>)}
                          </select>
                        </td>
                        <td><input type="number" min="1" value={line.quantity} onChange={e => updateLine(idx, 'quantity', e.target.value)} className="po-line-input" style={{ width: 60 }} /></td>
                        <td>
                          <input type="number" min="0" step="0.01" value={line.unit_price} disabled={!!line.rate_contract_id}
                            title={line.rate_contract_id ? 'Priced from the rate contract' : undefined}
                            onChange={e => updateLine(idx, 'unit_price', e.target.value)} className="po-line-input" style={{ width: 80 }} />
                          {line.rate_contract_id ? (
                            <div style={{ fontSize: 10, color: '#15803d', marginTop: 2 }}>
                              {contracts[line.item_id]?.contract_number || 'Rate contract'} · <button type="button" onClick={() => dropContract(idx)} style={{ border: 'none', background: 'none', color: '#6b7280', cursor: 'pointer', padding: 0, fontSize: 10, textDecoration: 'underline' }}>don't use</button>
                            </div>
                          ) : contracts[line.item_id] ? (
                            <button type="button" onClick={() => applyContract(idx, contracts[line.item_id])}
                              style={{ display: 'block', marginTop: 2, border: 'none', background: 'none', color: 'var(--color-primary, #6B3FDB)', cursor: 'pointer', padding: 0, fontSize: 10, fontWeight: 600 }}>
                              Use {contracts[line.item_id].contract_number} @ {fmtFull(contracts[line.item_id].rate)}
                            </button>
                          ) : null}
                        </td>
                        <td>
                          <select value={line.gst_rate} disabled={!!line.rate_contract_id} onChange={e => updateLine(idx, 'gst_rate', e.target.value)} className="po-line-select">
                            {[0,5,12,18,28].map(r => <option key={r}>{r}</option>)}
                          </select>
                        </td>
                        <td><input type="number" min="0" step="0.01" value={line.freight_amount ?? ''} placeholder="—" aria-label="Freight"
                          onChange={e => updateLine(idx, 'freight_amount', e.target.value)} className="po-line-input" style={{ width: 70 }} /></td>
                        <td><input type="number" min="0" step="0.01" value={line.ordering_charges ?? ''} placeholder="—" aria-label="Ordering charges"
                          onChange={e => updateLine(idx, 'ordering_charges', e.target.value)} className="po-line-input" style={{ width: 70 }} /></td>
                        <td className="po-line-amt">{fmtFull(line.taxable_amount)}</td>
                        <td className="po-line-amt">{fmtFull(line.gst_amount)}</td>
                        <td className="po-line-amt po-line-total">{fmtFull(line.amount)}</td>
                        <td>
                          {form.lines.length > 1 && (
                            <button onClick={() => removeLine(idx)} className="po-del-line"><X size={12} /></button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* totals */}
              <div className="po-totals">
                <div className="po-total-row"><span>Taxable Amount</span><span>{fmtFull(totals.taxable)}</span></div>
                <div className="po-total-row"><span>GST</span><span>{fmtFull(totals.gst)}</span></div>
                <div className="po-total-row po-grand-total"><span>Total</span><span>{fmtFull(totals.total)}</span></div>
                {totals.charges > 0 && (
                  <div className="po-total-row" style={{ fontSize: 12, color: '#6b7280' }}
                    title="Freight and ordering charges are recorded for total cost of ownership per component. They are not added to the order total.">
                    <span>Freight &amp; ordering charges (cost of ownership, not in total)</span><span>{fmtFull(totals.charges)}</span>
                  </div>
                )}
              </div>
              {/* Budget check on the cost centre's department, before GST (GST is
                  recoverable, not expense). Warn only (owner, 1 Dec 26). */}
              <BudgetCheckNotice costCenterId={form.cost_center_id || undefined} amount={totals.taxable}
                date={form.order_date} excludePoId={editingId || undefined} style={{ margin: '10px 0' }} />

              {/* ── Total cost of ownership ────────────────────────────────
                  The invoice total above is not the cost. This shows what the
                  order costs to own, and whether another approved vendor costs
                  less — while the drawer is still open. */}
              {(tcoBusy || tcoAdvice?.totals) && (
                <div style={{
                  marginTop: 14, padding: '13px 16px', borderRadius: 10, fontSize: 13, lineHeight: 1.55,
                  background: tcoAdvice?.advisory ? '#fffbeb' : '#f9fafb',
                  border: `1px solid ${tcoAdvice?.advisory ? '#fde68a' : '#e5e7eb'}`,
                  color: tcoAdvice?.advisory ? '#92400e' : '#4b5563',
                }}>
                  {tcoBusy && !tcoAdvice && <span style={{ color: '#9ca3af' }}>Costing this order…</span>}

                  {tcoAdvice?.totals && (
                    <>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontWeight: 700 }}>
                        <span>Total cost of ownership</span>
                        <span>{fmtFull(tcoAdvice.totals.chosen_tco_total)}</span>
                      </div>
                      <div style={{ fontSize: 11.5, color: '#9ca3af', marginTop: 2 }}>
                        Purchase price plus freight, carrying, ordering, inspection and rejects, less credit terms,
                        plus delivery risk — over a {tcoAdvice.basis?.horizon_months}-month horizon.
                      </div>

                      {tcoAdvice.advisory ? (
                        <div style={{ marginTop: 10, paddingTop: 9, borderTop: '1px solid #fde68a' }}>
                          <strong>{tcoAdvice.advisory.message}</strong>
                          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                            {tcoAdvice.advisory.lines.map(l => (
                              <li key={l.item_id}>
                                {l.item_name || `Item #${l.item_id}`} — <strong>{l.better_vendor}</strong> saves {fmtFull(l.saving)}
                              </li>
                            ))}
                          </ul>
                          <div style={{ marginTop: 7, fontSize: 11.5, color: '#a16207' }}>
                            Advisory only — there are good reasons to buy from a dearer source. This does not block the order.
                          </div>
                        </div>
                      ) : tcoAdvice.comparison_status === 'incomplete' ? (
                        // §216: with a vendor's freight unknown, "nothing cheaper"
                        // is not a finding — say what is missing instead.
                        <div role="status" style={{ marginTop: 8, color: '#991b1b', fontWeight: 600 }}>
                          No comparison — freight or exchange-rate inputs are missing for at least one vendor
                          {(tcoAdvice.lines || []).some(l => l.chosen_completeness === 'incomplete') && ' (including the chosen one)'}.
                          <div style={{ fontWeight: 400, fontSize: 11.5, marginTop: 4 }}>
                            Add the item's shipping weight, a freight lane to the main receiving point and an approved rate card under Procurement Settings → Freight.
                          </div>
                        </div>
                      ) : (
                        <div style={{ marginTop: 8, color: '#15803d', fontWeight: 600 }}>
                          {tcoAdvice.lines?.some(l => l.alternative_count > 0)
                            ? 'No approved vendor offers a lower total cost for these components.'
                            : 'No alternative vendor is priced for these components, so there is nothing to compare against.'}
                          {tcoAdvice.comparison_status === 'provisional' && (
                            <div style={{ fontWeight: 400, fontSize: 11.5, marginTop: 4, color: '#b45309' }}>
                              Provisional — uses assumed freight for at least one vendor; not a verified landed cost.
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
            <div className="po-drawer-ft">
              <button className="po-btn-outline" onClick={() => setDrawer(null)}>Cancel</button>
              <button className="po-btn-primary" onClick={handleCreate} disabled={submitting}>
                {submitting ? 'Saving…' : editingId ? 'Save Changes' : 'Create PO'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Detail Drawer ── */}
      {drawer === 'detail' && detail && (
        <div className="po-overlay" onClick={() => { setDrawer(null); setDetail(null); }}>
          <div className="po-drawer po-drawer-wide" onClick={e => e.stopPropagation()}>
            <div className="po-drawer-hd">
              <div>
                <span className="po-mono">{detail.po_number}</span>
                <h3 style={{ margin: '4px 0 0', fontSize: 16 }}>{detail.supplier_name}</h3>
              </div>
              <button className="po-icon-btn" onClick={() => { setDrawer(null); setDetail(null); }}><X size={16} /></button>
            </div>
            <div className="po-drawer-body">
              <div className="po-detail-meta-row">
                <span className="po-badge" style={{ background: sc(detail.status).bg, color: sc(detail.status).color }}>{detail.status}</span>
                <span className="po-meta-item">Order: {fmtD(detail.order_date)}</span>
                <span className="po-meta-item">Expected: {fmtD(expectedOf(detail))}</span>
                {Number(detail.revision_no) > 0 && <span className="po-meta-item">Revision {detail.revision_no}{detail.last_amended_at ? ` · ${fmtD(detail.last_amended_at)}` : ''}</span>}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button className="po-btn-outline" onClick={() => openPreview(detail)}><FileText size={13} /> Preview / Print</button>
                <button className="po-btn-outline" onClick={() => downloadPdf(detail)}><Download size={13} /> Download PDF</button>
                {MAILABLE.has((detail.status || '').toLowerCase()) && !readOnly && (
                  <button className="po-btn-outline" disabled={busyId === detail.id} onClick={() => emailVendor(detail)}><Mail size={13} /> E-mail vendor</button>
                )}
              </div>
              {detail.notes && <p className="po-detail-notes">{detail.notes}</p>}

              {(detail.lines || detail.items || []).length > 0 && (
                <div className="po-lines-wrap">
                  <table className="po-lines-table">
                    <thead>
                      <tr><th>Item</th><th>Qty</th><th>Rate</th><th>GST%</th><th>Freight</th><th>Ordering</th><th>Total</th></tr>
                    </thead>
                    <tbody>
                      {(detail.lines || detail.items || []).map((l, i) => (
                        <tr key={i}>
                          <td>{[l.item_code, l.item_name || l.name].filter(Boolean).join(' — ') || '—'}{l.contract_number && <div style={{ fontSize: 10, color: '#15803d' }}>Rate contract {l.contract_number}</div>}</td>
                          <td>{parseFloat(l.quantity) || 0}{l.received_quantity != null && parseFloat(l.received_quantity) > 0 ? ` (rcvd ${parseFloat(l.received_quantity)})` : ''}</td>
                          <td>{fmtFull(l.rate ?? l.unit_price)}</td>
                          <td>{parseFloat(l.tax_rate ?? l.gst_rate ?? 0)}%</td>
                          <td>{l.freight_amount == null ? '—' : fmtFull(l.freight_amount)}</td>
                          <td>{l.ordering_charges == null ? '—' : fmtFull(l.ordering_charges)}</td>
                          <td className="po-line-total">{fmtFull(l.amount || l.total_amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="po-totals">
                <div className="po-grand-total po-total-row">
                  <span>Total Amount</span><span>{fmtFull(detail.total_amount)}</span>
                </div>
              </div>

              {revisions?.revisions?.length > 0 && (
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: '#374151', marginBottom: 6 }}><History size={14} /> Amendment history</div>
                  {revisions.revisions.map(r => (
                    <div key={r.revision_no} style={{ border: '1px solid #f0f0f4', borderRadius: 8, padding: '8px 12px', marginBottom: 6, fontSize: 12 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                        <strong>Revision {r.revision_no}</strong>
                        <span style={{ color: '#6b7280' }}>{fmtD(r.created_at)}{r.amended_by_name ? ` · ${r.amended_by_name}` : ''}</span>
                      </div>
                      <div style={{ color: '#374151', margin: '3px 0' }}>{r.reason}</div>
                      {Array.isArray(r.changes) && r.changes.length > 0 && (
                        <ul style={{ margin: '2px 0 4px', paddingLeft: 16, color: '#6b7280' }}>
                          {r.changes.map((c, i) => <li key={i}>{typeof c === 'string' ? c : c.text || JSON.stringify(c)}</li>)}
                        </ul>
                      )}
                      <button type="button" onClick={() => openPreview(detail, r.revision_no)}
                        style={{ border: 'none', background: 'none', color: 'var(--color-primary, #6B3FDB)', cursor: 'pointer', padding: 0, fontSize: 12, fontWeight: 600 }}>
                        PDF as it was before this revision{r.previous_total != null ? ` (total ${fmtFull(r.previous_total)})` : ''}
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Vendor signs the PO (owner 26 Nov 26 — documents go for e-sign from their own page). */}
              {!['draft', 'cancelled', 'rejected', 'pending_approval'].includes(detail.status) && (
                <div style={{ marginTop: 14 }}>
                  <LinkedSignatures entityType="purchase_order" entityId={detail.id} recordLabel={`PO ${detail.po_number || detail.id}`}
                    recipientName={detail.supplier_name} recipientEmail={detail.supplier_email} title="Vendor e-signature" />
                </div>
              )}
            </div>
            <div className="po-drawer-ft">
              {actionButtons(detail, true)}
              <button className="po-btn-outline" onClick={() => { setDrawer(null); setDetail(null); }}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* ── PDF preview (print from here) ── */}
      {preview && (
        <div className="po-overlay" onClick={closePreview}>
          <div className="po-drawer" style={{ width: 900, height: 'calc(100vh - 48px)' }} onClick={e => e.stopPropagation()}>
            <div className="po-drawer-hd">
              <h3>{preview.title}</h3>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="po-btn-outline" onClick={printPreview}><Printer size={13} /> Print</button>
                <a className="po-btn-outline" href={preview.url} download={preview.filename} style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 4 }}><Download size={13} /> Download</a>
                <button className="po-icon-btn" onClick={closePreview}><X size={16} /></button>
              </div>
            </div>
            <iframe ref={previewFrame} title={preview.title} src={preview.url} style={{ flex: 1, border: 'none', width: '100%', minHeight: 500 }} />
          </div>
        </div>
      )}

      {/* ── Amend an issued order ── */}
      {amend && (
        <div className="po-overlay" onClick={() => setAmend(null)}>
          <div className="po-drawer po-drawer-wide" style={{ width: 820 }} onClick={e => e.stopPropagation()}>
            <div className="po-drawer-hd">
              <div>
                <span className="po-mono">{amend.po.po_number}</span>
                <h3 style={{ margin: '4px 0 0', fontSize: 16 }}>Amend order — becomes revision {Number(amend.po.revision_no || 0) + 1}</h3>
              </div>
              <button className="po-icon-btn" onClick={() => setAmend(null)}><X size={16} /></button>
            </div>
            <div className="po-drawer-body">
              <p style={{ margin: 0, fontSize: 12, color: '#6b7280' }}>
                The order as it stands now is kept as a snapshot. Lines already received cannot be removed, change item, or go below what was received.
                A higher total is checked against your approval limit.
              </p>
              <div className="po-lines-wrap">
                <table className="po-lines-table">
                  <thead><tr><th>Item</th><th>Received</th><th>Qty</th><th>Rate (₹)</th><th>GST %</th><th>Freight (₹)</th><th>Ordering (₹)</th><th>Total</th><th></th></tr></thead>
                  <tbody>
                    {amend.items.map((l, i) => {
                      const base = (parseFloat(l.quantity) || 0) * (parseFloat(l.rate) || 0);
                      const locked = l.received > 0;
                      return (
                        <tr key={l.id || `n${i}`}>
                          <td>
                            <select value={l.item_id} disabled={locked} onChange={e => setAmendLine(i, 'item_id', e.target.value)}
                              style={{ width: 170, padding: '4px 6px', border: '1px solid #e5e7eb', borderRadius: 6, fontSize: 12 }}>
                              <option value="">Select…</option>
                              {invItems.map(it => <option key={it.id} value={it.id}>{itemLabel(it)}</option>)}
                            </select>
                            {l.contract_number && <div style={{ fontSize: 10, color: '#15803d' }}>Rate contract {l.contract_number}</div>}
                          </td>
                          <td style={{ color: locked ? '#5b21b6' : '#9ca3af' }}>{l.received || '—'}</td>
                          <td><input type="number" min={l.received || 0} value={l.quantity} onChange={e => setAmendLine(i, 'quantity', e.target.value)} className="po-line-input" style={{ width: 70 }} /></td>
                          <td><input type="number" min="0" step="0.01" value={l.rate} disabled={!!l.rate_contract_id} onChange={e => setAmendLine(i, 'rate', e.target.value)} className="po-line-input" style={{ width: 90 }} /></td>
                          <td>
                            <select value={l.tax_rate} disabled={!!l.rate_contract_id} onChange={e => setAmendLine(i, 'tax_rate', e.target.value)} className="po-line-select">
                              {[0, 5, 12, 18, 28].map(r => <option key={r} value={r}>{r}</option>)}
                            </select>
                          </td>
                          <td><input type="number" min="0" step="0.01" value={l.freight_amount ?? ''} placeholder="—" aria-label="Freight" onChange={e => setAmendLine(i, 'freight_amount', e.target.value)} className="po-line-input" style={{ width: 70 }} /></td>
                          <td><input type="number" min="0" step="0.01" value={l.ordering_charges ?? ''} placeholder="—" aria-label="Ordering charges" onChange={e => setAmendLine(i, 'ordering_charges', e.target.value)} className="po-line-input" style={{ width: 70 }} /></td>
                          <td className="po-line-amt po-line-total">{fmtFull(base + base * (parseFloat(l.tax_rate) || 0) / 100)}</td>
                          <td>{!locked && amend.items.length > 1 && (
                            <button className="po-del-line" title="Remove line" onClick={() => setAmend(a => ({ ...a, items: a.items.filter((_, j) => j !== i) }))}><X size={12} /></button>
                          )}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div>
                <button className="po-add-line-btn" onClick={() => setAmend(a => ({ ...a, items: [...a.items, { id: null, item_id: '', item_label: '', quantity: 1, rate: '', tax_rate: 18, received: 0, rate_contract_id: '', freight_amount: '', ordering_charges: '' }] }))}><Plus size={13} /> Add Line</button>
              </div>
              <div className="po-totals">
                <div className="po-total-row"><span>Current total</span><span>{fmtFull(amend.po.total_amount)}</span></div>
                <div className="po-total-row po-grand-total"><span>Amended total</span><span>{fmtFull(amendTotal)}</span></div>
              </div>
              <div className="po-row2">
                <div className="po-field">
                  <label>Expected Delivery</label>
                  <input type="date" value={amend.expected_delivery_date} onChange={e => setAmend(a => ({ ...a, expected_delivery_date: e.target.value }))} />
                </div>
                <div className="po-field">
                  <label>Notes</label>
                  <input value={amend.notes} onChange={e => setAmend(a => ({ ...a, notes: e.target.value }))} />
                </div>
              </div>
              <div className="po-field">
                <label>Terms &amp; conditions</label>
                <textarea rows={2} value={amend.terms_conditions} onChange={e => setAmend(a => ({ ...a, terms_conditions: e.target.value }))} />
              </div>
              <div className="po-field">
                <label>Reason for the amendment *</label>
                <input value={amend.reason} placeholder="e.g. Vendor cannot supply 200 before March — quantity cut to 120" onChange={e => setAmend(a => ({ ...a, reason: e.target.value }))} />
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <input type="checkbox" checked={amend.email_vendor} onChange={e => setAmend(a => ({ ...a, email_vendor: e.target.checked }))} />
                E-mail the amended order to the vendor
              </label>
            </div>
            <div className="po-drawer-ft">
              <button className="po-btn-outline" onClick={() => setAmend(null)}>Cancel</button>
              <button className="po-btn-primary" onClick={saveAmend} disabled={submitting}>{submitting ? 'Saving…' : 'Save amendment'}</button>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}
