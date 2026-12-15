import { useState, useEffect, useRef } from 'react';
import api from '@/services/api/client';
import { Plus, X, Search, Package, CheckCircle, RefreshCw, Truck, AlertCircle, ChevronRight, ChevronLeft } from 'lucide-react';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import QualityTestsPanel from '@/features/quality/components/QualityTestsPanel';
import './GoodsReceipt.css';
import ListFilters, { useListFilters } from '../components/ListFilters';
import { PageHero, PageShell, LoadError } from '@/components/pulse-ui';

const STATUS_CFG = {
  pending:  { bg: '#ede9fe', color: '#5b21b6', label: 'Pending'  },
  partial:  { bg: '#dbeafe', color: '#1e40af', label: 'Partial'  },
  received: { bg: '#d1fae5', color: '#065f46', label: 'Received' },
  rejected: { bg: '#fee2e2', color: '#991b1b', label: 'Rejected' },
};
const sc = s => STATUS_CFG[(s||'').toLowerCase()] || STATUS_CFG.pending;

const today = () => new Date().toISOString().slice(0, 10);

// Inbound charges start as '' and not 0 on purpose. '' is sent as nothing at
// all, which the backend stores as NULL = "this consignment was not costed";
// a typed 0 is stored as a real measured zero and credits the vendor for a
// free delivery in the TCO comparison. The two are different facts and the
// form must be able to express both.
const emptyDetails = () => ({ received_date: today(), warehouse_id: '', notes: '', vendor_invoice_no: '', vendor_invoice_date: '', vendor_invoice_amount: '', freight_amount: '', insurance_amount: '', other_charges: '' });

export default function GoodsReceipt() {
  const { readOnly } = usePageAccess();
  const [grns,       setGrns]       = useState([]);
  const [loading,    setLoading]    = useState(false);
  const [showModal,  setShowModal]  = useState(false);
  const [saving,     setSaving]     = useState(false);
  const [search,     setSearch]     = useState('');
  const [statusF,    setStatusF]    = useState('All');
  const [toast,      setToast]      = useState(null);
  // A failed request used to become an empty array, so the screen said
  // "No goods receipts yet" when the truth was that the call was refused.
  const [loadErr,    setLoadErr]    = useState(null);
  const [qualityGrn, setQualityGrn] = useState(null);  // GRN whose quality tests are open

  /* ── wizard state ── */
  const [step,       setStep]       = useState(1);
  const [poList,     setPoList]     = useState([]);
  const [poSearch,   setPoSearch]   = useState('');
  const [poLoading,  setPoLoading]  = useState(false);
  const [selectedPO, setSelectedPO] = useState(null);
  const [poItems,    setPoItems]    = useState([]);
  const [itemRows,   setItemRows]   = useState({});
  const [warehouses, setWarehouses] = useState([]);
  const [details,    setDetails]    = useState(emptyDetails());

  const isMounted = useRef(true);
  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => { if (isMounted.current) setToast(null); }, 3000);
  };

  const load = () => {
    setLoading(true);
    setLoadErr(null);
    api.get('/procurement/grn', { params: { limit: 200 } })
      .then(r  => { if (isMounted.current) setGrns(Array.isArray(r.data) ? r.data : []); })
      .catch((e) => {
        if (!isMounted.current) return;
        setGrns([]);
        // The server's own message where there is one — it now answers with
        // sentences a storekeeper can act on.
        setLoadErr(e.response?.data?.error || e.message || 'The receipts could not be loaded.');
      })
      .finally(()=> { if (isMounted.current) setLoading(false); });
  };
  useEffect(() => { load(); }, []);

  /* ── open modal ── */
  const openModal = () => {
    setStep(1);
    setPoSearch('');
    setSelectedPO(null);
    setPoItems([]);
    setItemRows({});
    setDetails(emptyDetails());
    setShowModal(true);

    setPoLoading(true);
    Promise.allSettled([
      api.get('/procurement/purchase-orders'),
      api.get('/inventory/warehouses'),
    ]).then(([posR, whR]) => {
      if (!isMounted.current) return;
      const allPos = posR.status === 'fulfilled'
        ? (Array.isArray(posR.value.data) ? posR.value.data : posR.value.data?.orders || [])
        : [];
      setPoList(allPos.filter(p => p.status === 'approved' || p.status === 'partial' || p.status === 'sent'));
      const wh = whR.status === 'fulfilled' ? (whR.value.data || []) : [];
      setWarehouses(Array.isArray(wh) ? wh : []);
      setPoLoading(false);
    });
  };

  /* ── Step 1 → 2: select PO, fetch its items ── */
  const selectPO = async (po) => {
    setSelectedPO(po);
    try {
      const r = await api.get(`/procurement/purchase-orders/${po.id}`);
      if (!isMounted.current) return;
      const items = r.data.items || [];
      setPoItems(items);
      const rows = {};
      items.forEach(it => {
        const remaining = parseFloat(it.quantity || 0) - parseFloat(it.received_quantity || 0);
        rows[it.id] = {
          quantity_received: Math.max(0, remaining), quantity_rejected: 0, batch_number: '', expiry_date: '', remarks: '',
          // Supplier lot identity + warranty, captured at the door. Warranty defaults
          // to what was agreed on the PO line; blank lets the server inherit it.
          supplier_batch_no: '',
          supplier_warranty_months: it.warranty_months ?? '',
          // What inspecting this component on this delivery cost (14 Dec 26).
          // Blank = not known; 0 = not inspected. Feeds cost of ownership.
          inspection_cost: '',
        };
      });
      setItemRows(rows);
      setStep(2);
    } catch {
      showToast('Failed to load PO items', 'error');
    }
  };

  const updateRow = (id, field, val) => {
    setItemRows(prev => {
      const row = { ...prev[id] };
      const item = poItems.find(i => i.id === id);
      const maxQty = parseFloat(item?.quantity || 0) - parseFloat(item?.received_quantity || 0);
      if (field === 'quantity_received') {
        const v = Math.min(Math.max(0, Number(val) || 0), maxQty);
        row.quantity_received = v;
        if (row.quantity_rejected > v) row.quantity_rejected = v;
      } else if (field === 'quantity_rejected') {
        row.quantity_rejected = Math.min(Math.max(0, Number(val) || 0), row.quantity_received);
      } else {
        row[field] = val;
      }
      return { ...prev, [id]: row };
    });
  };

  /* ── Submit ── */
  const handleSave = async () => {
    if (!details.received_date) return showToast('Received date is required', 'error');
    if (!details.warehouse_id)  return showToast('Please select a warehouse', 'error');
    setSaving(true);
    try {
      await api.post('/procurement/grn', {
        po_id:         selectedPO.id,
        received_date: details.received_date,
        warehouse_id:  details.warehouse_id,
        notes:         details.notes,
        // Optional: when the vendor invoice is already in hand at receipt time,
        // the backend auto-creates the 3-way match right here (same request) —
        // no separate manual re-entry step needed. Omitted entirely when the
        // invoice isn't on hand yet, matching the backend's truthy check.
        ...(details.vendor_invoice_no ? {
          vendor_invoice_no:     details.vendor_invoice_no,
          vendor_invoice_date:   details.vendor_invoice_date || null,
          vendor_invoice_amount: details.vendor_invoice_amount ? parseFloat(details.vendor_invoice_amount) : 0,
        } : {}),
        // Inbound charges for THIS consignment. Each key is included only when
        // something was typed — `'' ? :` and not `|| 0`, so a blank box sends
        // no key and the column stays NULL. Sending 0 for an untouched field
        // would tell the costing model this lorry arrived free of charge.
        ...(details.freight_amount   !== '' ? { freight_amount:   parseFloat(details.freight_amount) }   : {}),
        ...(details.insurance_amount !== '' ? { insurance_amount: parseFloat(details.insurance_amount) } : {}),
        ...(details.other_charges    !== '' ? { other_charges:    parseFloat(details.other_charges) }    : {}),
        items: poItems.map(it => ({
          po_item_id:        it.id,
          item_id:           it.item_id,
          quantity_received: itemRows[it.id]?.quantity_received ?? 0,
          quantity_rejected: itemRows[it.id]?.quantity_rejected ?? 0,
          batch_number:      itemRows[it.id]?.batch_number || '',
          expiry_date:       itemRows[it.id]?.expiry_date || null,
          supplier_batch_no: itemRows[it.id]?.supplier_batch_no?.trim() || null,
          supplier_warranty_months: itemRows[it.id]?.supplier_warranty_months === '' || itemRows[it.id]?.supplier_warranty_months == null
            ? null : Number(itemRows[it.id].supplier_warranty_months),
          inspection_cost: itemRows[it.id]?.inspection_cost === '' || itemRows[it.id]?.inspection_cost == null
            ? null : Number(itemRows[it.id].inspection_cost),
          rate:              parseFloat(it.rate || 0),
          remarks:           itemRows[it.id]?.remarks || '',
        })),
      });
      if (!isMounted.current) return;
      setShowModal(false);
      load();
      showToast('GRN created successfully');
    } catch (e) {
      if (!isMounted.current) return;
      showToast(e.response?.data?.error || 'Failed to create GRN', 'error');
    } finally {
      if (isMounted.current) setSaving(false);
    }
  };

  const handleConfirm = async (id) => {
    try {
      const { data } = await api.put(`/procurement/grn/${id}`, { status: 'received' });
      if (!isMounted.current) return;
      load();
      // The server decides between 'received' and 'partial' — the receipt is
      // confirmed either way, but 'partial' means its purchase order is still
      // short, which the storekeeper needs to know before closing the file.
      showToast(data?.status === 'partial'
        ? 'Receipt confirmed — the purchase order is still short, so it stays open'
        : 'GRN confirmed as received');
    } catch (e) {
      if (!isMounted.current) return;
      // The server now refuses an impossible transition with a message that says
      // which one and why ("a goods receipt that is 'rejected' cannot become
      // 'received'"). Swallowing it and printing "Update failed" threw that away
      // and left the storekeeper with nothing to act on.
      showToast(e.response?.data?.error || 'Update failed', 'error');
    }
  };

  const filtered = grns.filter(g => {
    const q = search.toLowerCase();
    const matchSearch = !search ||
      [g.grn_number, g.supplier_name, g.po_number, g.vendor_name]
        .some(v => (v || '').toLowerCase().includes(q));
    const matchStatus = statusF === 'All' || g.status === statusF;
    return matchSearch && matchStatus;
  });

  // 10 Dec 26: supplier and receipt-date filters on top of search + status.
  const gf = useListFilters(filtered, {
    selects: [{ key: 'supplier', label: 'Supplier', get: g => g.supplier_name || g.vendor_name || '' }],
    date: g => g.received_date || g.grn_date || g.created_at,
  });
  const kpis = {
    total:    grns.length,
    pending:  grns.filter(g => g.status === 'pending').length,
    received: grns.filter(g => g.status === 'received').length,
    partial:  grns.filter(g => g.status === 'partial').length,
    rejected: grns.filter(g => g.status === 'rejected').length,
  };

  const filteredPOs = poList.filter(p => {
    const q = poSearch.toLowerCase();
    return !q || (p.po_number || '').toLowerCase().includes(q) || (p.supplier_name || '').toLowerCase().includes(q);
  });

  const step2Valid = poItems.length > 0 && poItems.some(it => (itemRows[it.id]?.quantity_received || 0) > 0);

  return (
    <PageShell dock={
      <PageHero
        icon={Truck}
        eyebrow="Procurement"
        title="Goods Receipt"
        subtitle="Track inward goods with GRN documentation"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={load} title="Refresh"><RefreshCw size={14} /></button>
          <button className="plh-cta plh-cta--ghost" title="Export CSV"
            onClick={async () => {
              // Was window.open('/api/procurement/grn/export') — a new tab sends
              // no login token, so it opened a "Session expired" error page
              // instead of the file (30 Nov 26 audit).
              try {
                const r = await api.get('/procurement/grn/export', { responseType: 'blob' });
                const url = URL.createObjectURL(new Blob([r.data], { type: 'text/csv' }));
                const a = Object.assign(document.createElement('a'), { href: url, download: `goods-receipts-${new Date().toISOString().slice(0, 10)}.csv` });
                a.click();
                URL.revokeObjectURL(url);
              } catch (e) {
                showToast(e.response?.status === 403 ? 'You do not have permission to export receipts.' : 'Export failed — try again.', 'error');
              }
            }}>
            ↓ Export
          </button>
          {!readOnly && (
            <button className="plh-cta" onClick={openModal}>
              <Plus size={14} /> New GRN
            </button>
          )}
        </>}
      />
    }>
      {toast && <div className={`grn-toast grn-toast-${toast.type}`}>{toast.msg}</div>}

      {readOnly && <ReadOnlyBanner />}


      {/* KPIs */}
      <div className="grn-kpis">
        <div className="grn-kpi">
          <div className="grn-kpi-icon" style={{ background: '#f5f3ff', color: '#6B3FDB' }}><Package size={18} /></div>
          <div><div className="grn-kpi-val">{kpis.total}</div><div className="grn-kpi-lbl">Total GRNs</div></div>
        </div>
        <div className="grn-kpi" onClick={() => setStatusF('pending')} style={{ cursor: 'pointer' }}>
          <div className="grn-kpi-icon" style={{ background: '#f5f3ff', color: '#6d28d9' }}><AlertCircle size={18} /></div>
          <div><div className="grn-kpi-val">{kpis.pending}</div><div className="grn-kpi-lbl">Pending</div></div>
        </div>
        <div className="grn-kpi" onClick={() => setStatusF('partial')} style={{ cursor: 'pointer' }}>
          <div className="grn-kpi-icon" style={{ background: '#eff6ff', color: '#2563eb' }}><Truck size={18} /></div>
          <div><div className="grn-kpi-val">{kpis.partial}</div><div className="grn-kpi-lbl">Partial</div></div>
        </div>
        <div className="grn-kpi" onClick={() => setStatusF('received')} style={{ cursor: 'pointer' }}>
          <div className="grn-kpi-icon" style={{ background: '#f0fdf4', color: '#16a34a' }}><CheckCircle size={18} /></div>
          <div><div className="grn-kpi-val">{kpis.received}</div><div className="grn-kpi-lbl">Received</div></div>
        </div>
      </div>

      {/* Filters */}
      <div className="grn-filters">
        <div className="grn-search">
          <Search size={14} />
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search GRN number, supplier, PO…"
          />
          {search && <button onClick={() => setSearch('')}><X size={13} /></button>}
        </div>
        <div className="grn-status-tabs">
          {[
            { key: 'All',      label: `All (${kpis.total})`           },
            { key: 'pending',  label: `Pending (${kpis.pending})`     },
            { key: 'partial',  label: `Partial (${kpis.partial})`     },
            { key: 'received', label: `Received (${kpis.received})`   },
            { key: 'rejected', label: `Rejected (${kpis.rejected})`   },
          ].map(({ key, label }) => (
            <button
              key={key}
              className={`grn-status-tab${statusF === key ? ' active' : ''}`}
              onClick={() => setStatusF(key)}
            >
              {label}
            </button>
          ))}
        </div>
        {statusF !== 'All' && (
          <button className="grn-clear" onClick={() => setStatusF('All')}>Clear</button>
        )}
      </div>
      <ListFilters f={gf} />

      {/* Table */}
      <div className="grn-table-wrap">
        {loading ? (
          <div className="grn-loading"><div className="grn-spinner" /></div>
        ) : loadErr ? (
          <LoadError message={loadErr} onRetry={load} />
        ) : gf.rows.length === 0 ? (
          <div className="grn-empty">
            <Package size={40} />
            <p>{search || statusF !== 'All' ? 'No receipts match your filters' : 'No goods receipts yet'}</p>
            {!search && statusF === 'All' && !readOnly && (
              <button className="grn-btn-primary" onClick={openModal}>
                <Plus size={14} /> Create First GRN
              </button>
            )}
          </div>
        ) : (
          <table className="grn-table">
            <thead>
              <tr>
                <th>GRN Number</th>
                <th>PO Reference</th>
                <th>Supplier</th>
                <th>Received Date</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {gf.rows.map((g, i) => {
                const cfg = sc(g.status);
                return (
                  <tr key={g.id || i}>
                    <td className="grn-grn-num">
                      {g.grn_number || `GRN-${String(g.id || i + 1).padStart(4, '0')}`}
                    </td>
                    <td className="grn-ref">{g.po_number || g.purchase_order_number || '—'}</td>
                    <td className="grn-supplier">{g.supplier_name || g.vendor_name || '—'}</td>
                    <td className="grn-date">
                      {(g.received_date || g.grn_date || g.created_at || '').slice(0, 10) || '—'}
                    </td>
                    <td>
                      <span className="grn-badge" style={{ background: cfg.bg, color: cfg.color }}>
                        {cfg.label}
                      </span>
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        {g.status === 'pending' && (
                          <button className="grn-confirm-btn" onClick={() => handleConfirm(g.id)}>
                            <CheckCircle size={12} /> Confirm
                          </button>
                        )}
                        <button
                          onClick={() => setQualityGrn(g)}
                          title="Quality tests for this receipt"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: '#ede9fe', color: '#6B3FDB', border: 'none', borderRadius: 6, padding: '4px 10px', cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
                          🧪 Quality{g.quality_status && !['not_required', null].includes(g.quality_status) ? ` · ${g.quality_status}` : ''}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* ── QUALITY TESTS MODAL ── */}
      {qualityGrn && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}
             onClick={e => e.target === e.currentTarget && setQualityGrn(null)}>
          <div style={{ background: '#fff', borderRadius: 12, padding: 24, width: 'min(880px, 96vw)', maxHeight: '88vh', overflowY: 'auto', boxShadow: '0 8px 32px rgba(0,0,0,0.2)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 }}>
              <div>
                <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>Quality Tests — {qualityGrn.grn_number || `GRN #${qualityGrn.id}`}</h2>
                <p style={{ margin: '2px 0 0', fontSize: 12, color: '#6b7280' }}>{qualityGrn.supplier_name || qualityGrn.vendor_name || ''} · Incoming material inspection</p>
              </div>
              <button onClick={() => setQualityGrn(null)}
                style={{ background: '#f3f4f6', border: 'none', borderRadius: 7, padding: '6px 12px', cursor: 'pointer', fontSize: 13 }}>Close</button>
            </div>
            <QualityTestsPanel
              source={{ grnId: qualityGrn.id }}
              title=""
              defaultStage="IQC"
              readOnly={readOnly}
              onChange={load}
            />
          </div>
        </div>
      )}

      {/* ── WIZARD MODAL ── */}
      {showModal && (
        <div className="grn-overlay" onClick={e => e.target === e.currentTarget && setShowModal(false)}>
          <div className="grn-modal">
            {/* Modal header */}
            <div className="grn-modal-hd">
              <div>
                <h2>New Goods Receipt Note</h2>
                <div className="grn-steps">
                  {['Select PO', 'Items & Quality', 'Details'].map((lbl, idx) => (
                    <div key={lbl} className={`grn-step${step === idx + 1 ? ' active' : step > idx + 1 ? ' done' : ''}`}>
                      <span className="grn-step-dot">{step > idx + 1 ? '✓' : idx + 1}</span>
                      <span className="grn-step-lbl">{lbl}</span>
                      {idx < 2 && <ChevronRight size={12} className="grn-step-arrow" />}
                    </div>
                  ))}
                </div>
              </div>
              <button className="grn-modal-close" onClick={() => setShowModal(false)}>
                <X size={18} />
              </button>
            </div>

            {/* ── STEP 1: Select PO ── */}
            {step === 1 && (
              <div className="grn-modal-body">
                <div className="grn-po-search">
                  <Search size={14} />
                  <input
                    autoFocus
                    value={poSearch}
                    onChange={e => setPoSearch(e.target.value)}
                    placeholder="Search PO number or supplier…"
                  />
                </div>
                {poLoading ? (
                  <div className="grn-loading" style={{ padding: '40px' }}><div className="grn-spinner" /></div>
                ) : filteredPOs.length === 0 ? (
                  <div className="grn-empty" style={{ padding: '40px 0' }}>
                    <Package size={32} />
                    <p>{poSearch ? 'No POs match your search' : 'No approved or partial POs available'}</p>
                  </div>
                ) : (
                  <div className="grn-po-list">
                    {filteredPOs.map(po => (
                      <button key={po.id} className="grn-po-item" onClick={() => selectPO(po)}>
                        <div className="grn-po-left">
                          <div className="grn-po-num">{po.po_number}</div>
                          <div className="grn-po-supplier">{po.supplier_name}</div>
                        </div>
                        <div className="grn-po-right">
                          <span className={`grn-po-status grn-po-status-${po.status}`}>
                            {po.status}
                          </span>
                          <span className="grn-po-date">{(po.order_date || '').slice(0, 10)}</span>
                        </div>
                        <ChevronRight size={14} className="grn-po-arrow" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* ── STEP 2: Items & Quality ── */}
            {step === 2 && (
              <div className="grn-modal-body">
                <div className="grn-po-banner">
                  <span className="grn-po-banner-num">{selectedPO?.po_number}</span>
                  <span className="grn-po-banner-sup">{selectedPO?.supplier_name}</span>
                </div>
                <div className="grn-items-wrap">
                  <table className="grn-items-table">
                    <thead>
                      <tr>
                        <th>Item</th>
                        <th>Pending Qty</th>
                        <th>Received</th>
                        <th>Rejected</th>
                        <th style={{ color: '#16a34a' }}>Accepted ↗</th>
                        <th title="The supplier's own batch / lot number on the packing — needed for recalls">Supplier lot no.</th>
                        <th title="Warranty the supplier gives on this item, in months. Pre-filled from the PO.">Supplier warranty (mo)</th>
                        <th title="What inspecting this component on this delivery cost (gauging, testing, inspector time). Leave blank if not known; 0 if not inspected. Used for total cost of ownership per component.">Inspection cost (₹)</th>
                        <th>Remarks</th>
                      </tr>
                    </thead>
                    <tbody>
                      {poItems.map(it => {
                        const row = itemRows[it.id] || { quantity_received: 0, quantity_rejected: 0, remarks: '' };
                        const maxQty = parseFloat(it.quantity || 0) - parseFloat(it.received_quantity || 0);
                        const accepted = Math.max(0, (row.quantity_received || 0) - (row.quantity_rejected || 0));
                        return (
                          <tr key={it.id}>
                            <td>
                              <div className="grn-item-name">{it.item_name}</div>
                              <div className="grn-item-code">{it.item_code} · {it.unit_of_measure}</div>
                            </td>
                            <td className="grn-qty-cell">{maxQty}</td>
                            <td className="grn-qty-cell">
                              <input
                                type="number"
                                className="grn-qty-input"
                                min={0}
                                max={maxQty}
                                value={row.quantity_received}
                                onChange={e => updateRow(it.id, 'quantity_received', e.target.value)}
                              />
                            </td>
                            <td className="grn-qty-cell">
                              <input
                                type="number"
                                className={`grn-qty-input${row.quantity_rejected > 0 ? ' rejected' : ''}`}
                                min={0}
                                max={row.quantity_received}
                                value={row.quantity_rejected}
                                onChange={e => updateRow(it.id, 'quantity_rejected', e.target.value)}
                              />
                            </td>
                            <td className="grn-qty-cell" style={{ fontWeight: 600, color: accepted > 0 ? '#16a34a' : '#9ca3af' }}>
                              {accepted}
                            </td>
                            <td>
                              <input
                                type="text"
                                className="grn-remarks-input"
                                value={row.supplier_batch_no || ''}
                                onChange={e => updateRow(it.id, 'supplier_batch_no', e.target.value)}
                                placeholder="e.g. LOT-2412A"
                              />
                            </td>
                            <td className="grn-qty-cell">
                              <input
                                type="number"
                                className="grn-qty-input"
                                min={0}
                                step={1}
                                value={row.supplier_warranty_months ?? ''}
                                onChange={e => updateRow(it.id, 'supplier_warranty_months', e.target.value === '' ? '' : Math.max(0, Math.round(Number(e.target.value) || 0)))}
                                placeholder="—"
                              />
                            </td>
                            <td className="grn-qty-cell">
                              <input
                                type="number"
                                className="grn-qty-input"
                                min={0}
                                step="0.01"
                                aria-label="Inspection cost"
                                value={row.inspection_cost ?? ''}
                                onChange={e => updateRow(it.id, 'inspection_cost', e.target.value === '' ? '' : Math.max(0, Number(e.target.value) || 0))}
                                placeholder="—"
                              />
                            </td>
                            <td>
                              <input
                                type="text"
                                className="grn-remarks-input"
                                value={row.remarks}
                                onChange={e => updateRow(it.id, 'remarks', e.target.value)}
                                placeholder="Optional"
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* ── STEP 3: GRN Details ── */}
            {step === 3 && (
              <div className="grn-modal-body">
                <div className="grn-po-banner">
                  <span className="grn-po-banner-num">{selectedPO?.po_number}</span>
                  <span className="grn-po-banner-sup">{selectedPO?.supplier_name}</span>
                </div>
                <div className="grn-form-row">
                  <div className="grn-field">
                    <label>Received Date <span>*</span></label>
                    <input
                      type="date"
                      value={details.received_date}
                      onChange={e => setDetails(p => ({ ...p, received_date: e.target.value }))}
                    />
                  </div>
                  <div className="grn-field">
                    <label>Warehouse <span>*</span></label>
                    <select
                      value={details.warehouse_id}
                      onChange={e => setDetails(p => ({ ...p, warehouse_id: e.target.value }))}
                      className="grn-select"
                    >
                      <option value="">Select warehouse…</option>
                      {warehouses.map(w => (
                        <option key={w.id} value={w.id}>{w.warehouse_name}</option>
                      ))}
                    </select>
                  </div>
                </div>
                {/*
                  Inbound charges for this delivery. Freight is a per-lorry
                  cost — the same PO received in three part-loads carries three
                  different carrier bills — so it is captured on the receipt,
                  not on the order. These feed the vendor's observed freight
                  ratio in Component 360's TCO comparison; until one is entered
                  that comparison falls back to the company's assumed rate and
                  labels the line "assumed".
                */}
                <div className="grn-charges-group">
                  <div className="grn-charges-head">
                    <span className="grn-charges-title">Inbound Charges</span>
                    <span className="grn-charges-hint">
                      Optional. Leave blank if not known — blank means “not costed”, while 0 means the vendor delivered free.
                    </span>
                  </div>
                  <div className="grn-form-row grn-form-row--3">
                    <div className="grn-field">
                      <label>Freight / Transport (₹)</label>
                      <input
                        type="number" min="0" step="0.01" inputMode="decimal"
                        value={details.freight_amount}
                        onChange={e => setDetails(p => ({ ...p, freight_amount: e.target.value }))}
                        placeholder="Carrier bill for this delivery"
                      />
                    </div>
                    <div className="grn-field">
                      <label>Insurance (₹)</label>
                      <input
                        type="number" min="0" step="0.01" inputMode="decimal"
                        value={details.insurance_amount}
                        onChange={e => setDetails(p => ({ ...p, insurance_amount: e.target.value }))}
                        placeholder="—"
                      />
                    </div>
                    <div className="grn-field">
                      <label>Other Charges (₹)</label>
                      <input
                        type="number" min="0" step="0.01" inputMode="decimal"
                        value={details.other_charges}
                        onChange={e => setDetails(p => ({ ...p, other_charges: e.target.value }))}
                        placeholder="Loading, handling, octroi…"
                      />
                    </div>
                  </div>
                </div>
                <div className="grn-field">
                  <label>Notes</label>
                  <textarea
                    rows={3}
                    value={details.notes}
                    onChange={e => setDetails(p => ({ ...p, notes: e.target.value }))}
                    placeholder="Any remarks or observations…"
                  />
                </div>
                <div className="grn-field">
                  <label>Vendor Invoice No <span style={{ fontWeight: 400, color: '#9ca3af' }}>(optional — if already on hand)</span></label>
                  <input
                    type="text"
                    value={details.vendor_invoice_no}
                    onChange={e => setDetails(p => ({ ...p, vendor_invoice_no: e.target.value }))}
                    placeholder="e.g. INV-2026-0456"
                  />
                </div>
                {details.vendor_invoice_no && (
                  <div className="grn-form-row">
                    <div className="grn-field">
                      <label>Invoice Date</label>
                      <input
                        type="date"
                        value={details.vendor_invoice_date}
                        onChange={e => setDetails(p => ({ ...p, vendor_invoice_date: e.target.value }))}
                      />
                    </div>
                    <div className="grn-field">
                      <label>Invoice Amount (₹)</label>
                      <input
                        type="number"
                        value={details.vendor_invoice_amount}
                        onChange={e => setDetails(p => ({ ...p, vendor_invoice_amount: e.target.value }))}
                        placeholder="0.00"
                      />
                    </div>
                  </div>
                )}
                {/* Summary */}
                <div className="grn-summary">
                  <div className="grn-summary-title">Items Summary</div>
                  {poItems.map(it => {
                    const row = itemRows[it.id] || {};
                    return (
                      <div key={it.id} className="grn-summary-row">
                        <span className="grn-summary-name">{it.item_name}</span>
                        <span className="grn-summary-qty">
                          Received: <strong>{row.quantity_received || 0}</strong>
                          {row.quantity_rejected > 0 && (
                            <> · Rejected: <strong className="text-red">{row.quantity_rejected}</strong></>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Footer */}
            <div className="grn-modal-ft">
              {step > 1 ? (
                <button className="grn-btn-cancel" onClick={() => setStep(s => s - 1)}>
                  <ChevronLeft size={14} /> Back
                </button>
              ) : (
                <button className="grn-btn-cancel" onClick={() => setShowModal(false)}>Cancel</button>
              )}
              {step < 3 ? (
                <button
                  className="grn-btn-primary"
                  disabled={step === 2 && !step2Valid}
                  onClick={() => setStep(s => s + 1)}
                >
                  Next <ChevronRight size={14} />
                </button>
              ) : (
                <button
                  type="submit"
                  className="grn-btn-primary"
                  onClick={handleSave}
                  disabled={saving || !details.received_date || !details.warehouse_id}
                >
                  {saving ? 'Creating…' : 'Create GRN'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}
