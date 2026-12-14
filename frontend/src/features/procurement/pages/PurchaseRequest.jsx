import { useState, useCallback, useEffect, useRef } from 'react';
import {
  Plus, Search, RefreshCw, X, ShoppingCart, CheckCircle, XCircle,
  Trash2, ArrowRight, ClipboardList, Pencil, Send, Ban,
} from 'lucide-react';
import api from '@/services/api/client';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import './PurchaseRequest.css';
import { PageHero, PageShell } from '@/components/pulse-ui';
import BudgetCheckNotice from '@/features/finance/components/BudgetCheckNotice';
import ListFilters, { useListFilters } from '../components/ListFilters';

const STATUS_META = {
  draft:             { bg: '#f3f4f6', color: '#6b7280', label: 'Draft'            },
  pending_approval:  { bg: '#ede9fe', color: '#5b21b6', label: 'Pending Approval' },
  // `pending` is the pre-repair spelling (before migration 20260902000003).
  // Aliased rather than dropped — an unrecognised status must never silently
  // read as a different one.
  pending:           { bg: '#ede9fe', color: '#5b21b6', label: 'Pending Approval' },
  approved:          { bg: '#dcfce7', color: '#15803d', label: 'Approved'         },
  rejected:          { bg: '#fee2e2', color: '#dc2626', label: 'Rejected'         },
  converted_to_po:   { bg: '#dbeafe', color: '#1d4ed8', label: 'Ordered'          },
  cancelled:         { bg: '#f3f4f6', color: '#9ca3af', label: 'Cancelled'        },
};
const sm = s => STATUS_META[(s || '').replace(/ /g, '_').toLowerCase()] || { bg: '#f3f4f6', color: '#6b7280', label: s || '—' };
// A request a manager approved and the super admin has not yet (two-level approval, 3 Dec 26).
const smOf = (pr) => (pr?.status === 'pending_approval' && pr?.manager_approved_at
  ? { bg: '#fef3c7', color: '#92400e', label: 'Manager approved — waiting for super admin' }
  : sm(pr?.status));

const PRIORITY_META = {
  urgent: { bg: '#fee2e2', color: '#dc2626', label: 'Urgent'  },
  high:   { bg: '#ede9fe', color: '#5b21b6', label: 'High'    },
  medium: { bg: '#ede9fe', color: '#5b21b6', label: 'Medium'  },
  low:    { bg: '#f3f4f6', color: '#6b7280', label: 'Low'     },
};
const pm = p => PRIORITY_META[(p || 'medium').toLowerCase()] || PRIORITY_META.medium;

const fmt = n => `₹${parseFloat(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtD = d => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—';
const itemLabel = it => [it?.item_code, it?.item_name].filter(Boolean).join(' — ') || `Item #${it?.id}`;
const listOf = (d, ...keys) => { for (const k of keys) if (Array.isArray(d?.[k])) return d[k]; return Array.isArray(d) ? d : []; };

const emptyItem = () => ({ item_id: '', item_name: '', quantity: 1, expected_price: 0, remarks: '' });
const emptyForm = () => ({
  request_date:  new Date().toISOString().split('T')[0],
  required_date: '',
  department:    '',
  priority:      'medium',
  notes:         '',
  // The order this requisition is for — keeps procurement traceable to the
  // customer order (the server fills sales order / project from a production order).
  sales_order_id:      '',
  production_order_id: '',
  project_id:          '',
  items:         [emptyItem()],
});

// Editable while the requester still owns it (see PUT /purchase-requests/:id).
const EDITABLE = new Set(['draft', 'rejected']);
const TABS = ['draft', 'pending_approval', 'approved', 'rejected', 'converted_to_po', 'cancelled'];

export default function PurchaseRequest() {
  const { readOnly } = usePageAccess();
  const [prs,         setPRs]         = useState([]);
  const [departments, setDepartments] = useState([]);
  const [invItems,    setInvItems]    = useState([]);
  const [vendors,     setVendors]     = useState([]);
  const [salesOrders, setSalesOrders] = useState([]);
  const [prodOrders,  setProdOrders]  = useState([]);
  const [projects,    setProjects]    = useState([]);
  const [loading,     setLoading]     = useState(false);
  const [search,      setSearch]      = useState('');
  const [fStatus,     setFStatus]     = useState('');
  // { mode: 'create' } | { mode: 'edit', id, number }
  const [editor,      setEditor]      = useState(null);
  const [form,        setForm]        = useState(emptyForm());
  const [submitting,  setSubmitting]  = useState(false);
  const [actioningId, setActioningId] = useState(null);
  const [toast,       setToast]       = useState(null);
  const [detail,      setDetail]      = useState(null);   // full PR with items
  const [convert,     setConvert]     = useState(null);   // { pr, supplier_id, links }

  const isMounted = useRef(true);
  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3500);
  };

  // The status filter is applied on this page, not the server, so the tab
  // counts always describe the whole register rather than the current tab.
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get('/procurement/purchase-requests');
      if (!isMounted.current) return;
      setPRs(listOf(res.data, 'purchase_requests', 'rows'));
    } catch {
      if (!isMounted.current) return;
      setPRs([]);
      showToast('Failed to load purchase requests', 'error');
    } finally { if (isMounted.current) setLoading(false); }
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    api.get('/orgchart/departments')
      .then(r => { if (isMounted.current) setDepartments(r.data?.data || r.data || []); })
      .catch(() => { if (isMounted.current) showToast('Could not load departments', 'error'); });
    api.get('/inventory/items')
      .then(r => { if (isMounted.current) setInvItems(listOf(r.data, 'items', 'data')); })
      .catch(() => {});
    api.get('/procurement/vendors')
      .then(r => { if (isMounted.current) setVendors(listOf(r.data, 'vendors', 'suppliers').filter(v => String(v.status || 'active').toLowerCase() === 'active')); })
      .catch(() => {});
    // Open orders only — a requisition is raised for work still to be done.
    api.get('/sales/orders')
      .then(r => { if (isMounted.current) setSalesOrders(listOf(r.data, 'data', 'orders').filter(o => !['cancelled', 'completed', 'closed'].includes(String(o.order_status || '').toLowerCase()))); })
      .catch(() => {});
    api.get('/production/orders')
      .then(r => { if (isMounted.current) setProdOrders(listOf(r.data, 'data', 'orders').filter(o => !['completed', 'closed', 'cancelled'].includes(String(o.status || '').toLowerCase()))); })
      .catch(() => {});
    // Live projects (14 Dec 26) — a requisition can be raised straight for a
    // project, so its material cost reaches the project. Hidden without Projects access.
    api.get('/projects/projects')
      .then(r => { if (isMounted.current) setProjects(listOf(r.data, 'data', 'projects').filter(p => !['completed', 'cancelled'].includes(String(p.status || '').toLowerCase()))); })
      .catch(() => {});
  }, []);

  const fetchPr = async (id) => (await api.get(`/procurement/purchase-requests/${id}`)).data;

  const openDetail = async (pr) => {
    try { const full = await fetchPr(pr.id); if (isMounted.current) setDetail(full); }
    catch (e) { showToast(e.response?.data?.error || 'Could not open the request', 'error'); }
  };

  const openEdit = (pr) => {
    setForm({
      request_date:  (pr.request_date || '').slice(0, 10) || new Date().toISOString().slice(0, 10),
      required_date: (pr.required_date || '').slice(0, 10),
      department:    pr.department || '',
      priority:      pr.priority || 'medium',
      notes:         pr.notes || '',
      sales_order_id:      pr.sales_order_id ?? '',
      production_order_id: pr.production_order_id ?? '',
      project_id:          pr.project_id ?? '',
      items: (pr.items?.length ? pr.items : [emptyItem()]).map(i => ({
        item_id: i.item_id ?? '', item_name: i.item_name || '', quantity: parseFloat(i.quantity) || 1,
        expected_price: parseFloat(i.expected_price) || 0, remarks: i.remarks || '',
      })),
    });
    setDetail(null);
    setEditor({ mode: 'edit', id: pr.id, number: pr.request_number });
  };

  const handleSave = async () => {
    if (!form.items.some(i => i.item_id || String(i.item_name).trim())) return showToast('Add at least one item', 'error');
    setSubmitting(true);
    try {
      if (editor?.mode === 'edit') {
        await api.put(`/procurement/purchase-requests/${editor.id}`, form);
        showToast('Purchase request updated');
      } else {
        await api.post('/procurement/purchase-requests', form);
        showToast('Purchase request submitted for approval');
      }
      if (!isMounted.current) return;
      setEditor(null);
      setForm(emptyForm());
      load();
    } catch (e) {
      if (!isMounted.current) return;
      showToast(e.response?.data?.error || 'Failed to save purchase request', 'error');
    } finally {
      if (isMounted.current) setSubmitting(false);
    }
  };

  const act = async (id, fn, okMsg) => {
    if (actioningId) return;
    setActioningId(id);
    try {
      const res = await fn();
      if (!isMounted.current) return;
      showToast(typeof okMsg === 'function' ? okMsg(res) : okMsg);
      setDetail(null);
      load();
      return true;
    } catch (e) {
      if (!isMounted.current) return false;
      showToast(e.response?.data?.error || 'Action failed', 'error');
      return false;
    } finally { if (isMounted.current) setActioningId(null); }
  };

  const handleApprove = id => act(id, () => api.put(`/procurement/purchase-requests/${id}/approve`), res => {
    const level = res.data?.approval_level;
    // Two-level approval (3 Dec 26): a manager's approval is step 1.
    if (res.data?.stage === 'awaiting_super_admin') return 'Approved by you — the super admin gives the final approval';
    return level === 'auto' ? 'PR auto-approved (below threshold)' : `PR approved (${(level || '').toUpperCase()} level)`;
  });

  const handleReject = (id) => {
    const reason = window.prompt('Why is this request being rejected? The requester will see this.');
    if (reason === null) return;
    if (!reason.trim()) return showToast('A reason is required to reject', 'error');
    act(id, () => api.put(`/procurement/purchase-requests/${id}/reject`, { remarks: reason.trim() }), 'Purchase request rejected');
  };

  const handleSubmitForApproval = id => act(id, () => api.patch(`/procurement/purchase-requests/${id}/submit`), 'Sent for approval');

  const handleCancel = (id) => {
    if (!window.confirm('Cancel this purchase request? It stays on record as Cancelled.')) return;
    act(id, () => api.patch(`/procurement/purchase-requests/${id}/cancel`), 'Purchase request cancelled');
  };

  // Convert asks for the supplier — the PR carries none, and an order without
  // one could never be approved — and lets free-text lines be linked to the
  // Item Master so the order can be received into stock.
  const openConvert = async (pr) => {
    try {
      const full = pr.items ? pr : await fetchPr(pr.id);
      if (!isMounted.current) return;
      setDetail(null);
      setConvert({ pr: full, supplier_id: '', links: {} });
    } catch (e) { showToast(e.response?.data?.error || 'Could not open the request', 'error'); }
  };

  const doConvert = () => {
    const { pr, supplier_id, links } = convert;
    if (!supplier_id) return showToast('Choose the supplier', 'error');
    const missing = (pr.items || []).filter(i => !i.item_id && !links[i.id]);
    if (missing.length) return showToast('Link every line to an Item Master item', 'error');
    act(pr.id, () => api.patch(`/procurement/purchase-requests/${pr.id}/convert-to-po`, { supplier_id, item_links: links }),
      res => `PO ${res.data.po_number} created as a draft — open Purchase Orders to approve and send it`)
      .then(ok => { if (ok && isMounted.current) setConvert(null); });
  };

  const addItem    = () => setForm(f => ({ ...f, items: [...f.items, emptyItem()] }));
  const removeItem = idx => setForm(f => ({ ...f, items: f.items.filter((_, i) => i !== idx) }));
  const setItem    = (idx, k, v) => setForm(f => {
    const items = [...f.items];
    items[idx] = { ...items[idx], [k]: v };
    return { ...f, items };
  });
  const pickItem = (idx, id) => setForm(f => {
    const items = [...f.items];
    const it = invItems.find(x => String(x.id) === String(id));
    items[idx] = {
      ...items[idx], item_id: id,
      item_name: it ? it.item_name : items[idx].item_name,
      expected_price: it && !(parseFloat(items[idx].expected_price) > 0) ? (parseFloat(it.standard_cost) || 0) : items[idx].expected_price,
    };
    return { ...f, items };
  });
  const setF = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const displayed = prs.filter(p => {
    const q = search.toLowerCase();
    return (!q || p.request_number?.toLowerCase().includes(q) || p.requested_by?.toLowerCase().includes(q) || `${p.first_name || ''} ${p.last_name || ''}`.toLowerCase().includes(q) || p.department?.toLowerCase().includes(q))
        && (!fStatus || p.status === fStatus);
  });

  // 10 Dec 26: department, priority and request-date filters on top of search + status.
  const pf = useListFilters(displayed, {
    selects: [
      { key: 'department', label: 'Department', get: p => p.department || '' },
      { key: 'priority', label: 'Priority', plural: 'priorities', get: p => p.priority || '' },
    ],
    date: p => p.request_date || p.created_at,
  });
  const counts = TABS.reduce((acc, s) => { acc[s] = prs.filter(p => p.status === s).length; return acc; }, {});
  const lineTotal = form.items.reduce((s, i) => s + (parseFloat(i.quantity) || 0) * (parseFloat(i.expected_price) || 0), 0);
  const requestor = pr => pr.requested_by || (pr.first_name ? `${pr.first_name} ${pr.last_name || ''}`.trim() : 'System');

  const rowActions = (pr) => !readOnly && (
    <div className="pr-row-actions" onClick={e => e.stopPropagation()}>
      {EDITABLE.has(pr.status) && (
        <button className="pr-convert-btn" title="Send for approval" disabled={!!actioningId} onClick={() => handleSubmitForApproval(pr.id)}>
          <Send size={13} /> Submit
        </button>
      )}
      {pr.status === 'pending_approval' && (
        <>
          <button className="pr-approve-btn" title="Approve" disabled={!!actioningId} onClick={() => handleApprove(pr.id)}><CheckCircle size={14} /></button>
          <button className="pr-reject-btn" title="Reject"  disabled={!!actioningId} onClick={() => handleReject(pr.id)}><XCircle size={14} /></button>
        </>
      )}
      {pr.status === 'approved' && (
        <button className="pr-convert-btn" title="Convert to PO" disabled={!!actioningId} onClick={() => openConvert(pr)}>
          <ArrowRight size={14} /> To PO
        </button>
      )}
    </div>
  );

  return (
    <PageShell dock={
      <PageHero
        icon={ClipboardList}
        eyebrow="Procurement"
        title="Purchase Requests"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={load}><RefreshCw size={14} /></button>
          <button className="plh-cta plh-cta--ghost" title="Export CSV"
            onClick={async () => {
              try {
                const r = await api.get('/procurement/purchase-requests/export', { responseType: 'blob' });
                const url = URL.createObjectURL(r.data);
                const a = document.createElement('a');
                a.href = url;
                a.download = `purchase-requests-${new Date().toISOString().slice(0,10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              } catch { showToast('Export failed', 'error'); }
            }}>
            ↓ Export
          </button>
          {!readOnly && (
            <button className="plh-cta" onClick={() => { setForm(emptyForm()); setEditor({ mode: 'create' }); }}>
              <Plus size={14} /> New Request
            </button>
          )}
        </>}
      />
    }>
      {toast && <div className={`pr-toast pr-toast-${toast.type}`}>{toast.msg}</div>}

      {readOnly && <ReadOnlyBanner />}

      <div className="pr-filters">
        <div className="pr-search">
          <Search size={14} />
          <input placeholder="Search PR number, requestor…" value={search} onChange={e => setSearch(e.target.value)} />
          {search && <button onClick={() => setSearch('')}><X size={12} /></button>}
        </div>
        <div className="pr-tabs">
          <button className={`pr-tab${!fStatus ? ' pr-tab-active' : ''}`} onClick={() => setFStatus('')}>
            All <span className="pr-tab-count">{prs.length}</span>
          </button>
          {TABS.map(s => (
            <button key={s} className={`pr-tab${fStatus === s ? ' pr-tab-active' : ''}`} onClick={() => setFStatus(s)}>
              {sm(s).label} <span className="pr-tab-count">{counts[s] || 0}</span>
            </button>
          ))}
        </div>
      </div>
      <ListFilters f={pf} />

      {loading ? (
        <div className="pr-loading"><div className="pr-spinner" /></div>
      ) : pf.rows.length === 0 ? (
        <div className="pr-empty">
          <ShoppingCart size={40} color="#d1d5db" />
          <p>No purchase requests found</p>
          {!readOnly && <button className="pr-btn-primary" onClick={() => { setForm(emptyForm()); setEditor({ mode: 'create' }); }}><Plus size={14} /> New Request</button>}
        </div>
      ) : (
        <div className="pr-table-wrap">
          <table className="pr-table">
            <thead>
              <tr>
                <th>PR Number</th>
                <th>Request Date</th>
                <th>Requested By</th>
                <th>Dept</th>
                <th>Required By</th>
                <th>Priority</th>
                <th>Est. Value</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {pf.rows.map(pr => {
                const s  = smOf(pr);
                const p  = pm(pr.priority);
                const who = requestor(pr);
                return (
                  <tr key={pr.id} className="pr-row" style={{ cursor: 'pointer' }} onClick={() => openDetail(pr)}>
                    <td><span className="pr-num">{pr.request_number}</span></td>
                    <td>{fmtD(pr.request_date)}</td>
                    <td>
                      <div className="pr-req-cell">
                        <div className="pr-avatar">{(who || '?').charAt(0)}</div>
                        {who}
                      </div>
                    </td>
                    <td>{pr.department || '—'}</td>
                    <td>{fmtD(pr.required_date)}</td>
                    <td>{pr.priority && <span className="pr-badge" style={{ background: p.bg, color: p.color }}>{p.label}</span>}</td>
                    <td><span className="pr-amount">{fmt(pr.total_amount)}</span></td>
                    <td><span className="pr-badge" style={{ background: s.bg, color: s.color }}>{s.label}</span></td>
                    <td>{rowActions(pr)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Record dialog ─────────────────────────────────────────────── */}
      {detail && (
        <div className="pr-overlay" onClick={() => setDetail(null)}>
          <div className="pr-drawer" style={{ width: 680 }} onClick={e => e.stopPropagation()}>
            <div className="pr-drawer-hd">
              <h3>{detail.request_number} <span className="pr-badge" style={{ marginLeft: 8, background: smOf(detail).bg, color: smOf(detail).color }}>{smOf(detail).label}</span></h3>
              <button className="pr-icon-btn" onClick={() => setDetail(null)}><X size={16} /></button>
            </div>
            <div className="pr-drawer-body">
              <div className="pr-row2">
                <div className="pr-field"><label>Requested By</label><div>{requestor(detail)}</div></div>
                <div className="pr-field"><label>Department</label><div>{detail.department || '—'}</div></div>
              </div>
              <div className="pr-row2">
                <div className="pr-field"><label>Request Date</label><div>{fmtD(detail.request_date)}</div></div>
                <div className="pr-field"><label>Required By</label><div>{fmtD(detail.required_date)}</div></div>
              </div>
              <div className="pr-row2">
                <div className="pr-field"><label>Priority</label><div>{pm(detail.priority).label}</div></div>
                <div className="pr-field"><label>Estimated Value</label><div><strong>{fmt(detail.total_amount)}</strong></div></div>
              </div>
              <div className="pr-row2">
                <div className="pr-field"><label>For Sales Order</label><div>{detail.sales_order_number || '—'}</div></div>
                <div className="pr-field"><label>For Production Order</label><div>{detail.production_order_no || '—'}{detail.project_code ? ` · ${detail.project_code}` : ''}</div></div>
              </div>
              {detail.status === 'pending_approval' && (
                <BudgetCheckNotice department={detail.department} prId={detail.id} amount={detail.total_amount} date={detail.request_date} />
              )}
              {detail.status === 'rejected' && detail.rejection_reason && (
                <div style={{ background: '#fef2f2', color: '#991b1b', borderRadius: 8, padding: '10px 12px', fontSize: 13 }}>
                  <strong>Rejected:</strong> {detail.rejection_reason}
                </div>
              )}
              <div className="pr-items-section">
                <div className="pr-items-hd"><span>Items</span></div>
                <table className="pr-table" style={{ fontSize: 13 }}>
                  <thead><tr><th>Item</th><th>Qty</th><th>Est. Price</th><th>Amount</th><th>Remarks</th></tr></thead>
                  <tbody>
                    {(detail.items || []).length === 0 && <tr><td colSpan={5} style={{ color: '#9ca3af' }}>No line items — edit the request to add them.</td></tr>}
                    {(detail.items || []).map(i => (
                      <tr key={i.id}>
                        <td>
                          {i.item_code ? `${i.item_code} — ` : ''}{i.item_name || '—'}
                          {!i.item_id && <div style={{ color: '#b45309', fontSize: 11 }}>Not linked to Item Master</div>}
                        </td>
                        <td>{parseFloat(i.quantity) || 0}</td>
                        <td>{fmt(i.expected_price)}</td>
                        <td>{fmt((parseFloat(i.quantity) || 0) * (parseFloat(i.expected_price) || 0))}</td>
                        <td>{i.remarks || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {detail.notes && <div className="pr-field"><label>Notes</label><div style={{ whiteSpace: 'pre-wrap' }}>{detail.notes}</div></div>}
            </div>
            <div className="pr-drawer-ft">
              {!readOnly && ['draft', 'pending_approval', 'approved', 'rejected'].includes(detail.status) && (
                <button className="pr-btn-outline" disabled={!!actioningId} onClick={() => handleCancel(detail.id)}><Ban size={13} /> Cancel Request</button>
              )}
              <div style={{ flex: 1 }} />
              {!readOnly && EDITABLE.has(detail.status) && (
                <>
                  <button className="pr-btn-outline" onClick={() => openEdit(detail)}><Pencil size={13} /> Edit</button>
                  <button className="pr-btn-primary" disabled={!!actioningId} onClick={() => handleSubmitForApproval(detail.id)}><Send size={13} /> Submit for Approval</button>
                </>
              )}
              {!readOnly && detail.status === 'pending_approval' && (
                <>
                  <button className="pr-btn-outline" disabled={!!actioningId} onClick={() => handleReject(detail.id)}>Reject</button>
                  <button className="pr-btn-primary" disabled={!!actioningId} onClick={() => handleApprove(detail.id)}>Approve</button>
                </>
              )}
              {!readOnly && detail.status === 'approved' && (
                <button className="pr-btn-primary" onClick={() => openConvert(detail)}><ArrowRight size={13} /> Convert to PO</button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── Convert to PO ─────────────────────────────────────────────── */}
      {convert && (
        <div className="pr-overlay" onClick={() => setConvert(null)}>
          <div className="pr-drawer" onClick={e => e.stopPropagation()}>
            <div className="pr-drawer-hd">
              <h3>Convert {convert.pr.request_number} to a Purchase Order</h3>
              <button className="pr-icon-btn" onClick={() => setConvert(null)}><X size={16} /></button>
            </div>
            <div className="pr-drawer-body">
              <div className="pr-field">
                <label>Supplier *</label>
                <select value={convert.supplier_id} onChange={e => setConvert(c => ({ ...c, supplier_id: e.target.value }))}>
                  <option value="">Select supplier…</option>
                  {vendors.map(v => <option key={v.id} value={v.id}>{v.vendor_name}{v.vendor_code ? ` (${v.vendor_code})` : ''}</option>)}
                </select>
              </div>
              {(convert.pr.items || []).filter(i => !i.item_id).map(i => (
                <div className="pr-field" key={i.id}>
                  <label>Link “{i.item_name || 'unnamed line'}” to Item Master *</label>
                  <select value={convert.links[i.id] || ''} onChange={e => setConvert(c => ({ ...c, links: { ...c.links, [i.id]: e.target.value } }))}>
                    <option value="">Select item…</option>
                    {invItems.map(it => <option key={it.id} value={it.id}>{itemLabel(it)}</option>)}
                  </select>
                </div>
              ))}
              <p style={{ fontSize: 12, color: '#6b7280', margin: 0 }}>
                The order is created as a draft at the requested prices, with GST from each item's master rate.
                Review it in Purchase Orders, then approve and send it to the supplier.
              </p>
            </div>
            <div className="pr-drawer-ft">
              <button className="pr-btn-outline" onClick={() => setConvert(null)}>Cancel</button>
              <button className="pr-btn-primary" disabled={!!actioningId} onClick={doConvert}>Create Purchase Order</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Create / edit ─────────────────────────────────────────────── */}
      {editor && (
        <div className="pr-overlay" onClick={() => setEditor(null)}>
          <div className="pr-drawer" style={{ width: 720 }} onClick={e => e.stopPropagation()}>
            <div className="pr-drawer-hd">
              <h3>{editor.mode === 'edit' ? `Edit ${editor.number}` : 'New Purchase Request'}</h3>
              <button className="pr-icon-btn" onClick={() => setEditor(null)}><X size={16} /></button>
            </div>
            <div className="pr-drawer-body">
              <div className="pr-row2">
                <div className="pr-field">
                  <label>Request Date</label>
                  <input type="date" value={form.request_date} onChange={e => setF('request_date', e.target.value)} />
                </div>
                <div className="pr-field">
                  <label>Required By</label>
                  <input type="date" value={form.required_date} onChange={e => setF('required_date', e.target.value)} />
                </div>
              </div>
              <div className="pr-row2">
                <div className="pr-field">
                  <label>Department</label>
                  <select value={form.department} onChange={e => setF('department', e.target.value)}>
                    <option value="">Select department…</option>
                    {departments.map(d => {
                      const name = typeof d === 'string' ? d : (d.name || d.department_name);
                      return <option key={name} value={name}>{name}</option>;
                    })}
                  </select>
                </div>
                <div className="pr-field">
                  <label>Priority</label>
                  <select value={form.priority} onChange={e => setF('priority', e.target.value)}>
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                    <option value="urgent">Urgent</option>
                  </select>
                </div>
              </div>

              <div className="pr-row2">
                <div className="pr-field">
                  <label>For Sales Order</label>
                  <select value={form.sales_order_id} onChange={e => setF('sales_order_id', e.target.value)}>
                    <option value="">Not for a specific order</option>
                    {salesOrders.map(o => (
                      <option key={o.id} value={o.id}>{o.order_number}{o.customer_name ? ` — ${o.customer_name}` : ''}</option>
                    ))}
                  </select>
                </div>
                <div className="pr-field">
                  <label>For Production Order</label>
                  <select value={form.production_order_id} onChange={e => setF('production_order_id', e.target.value)}>
                    <option value="">Not for a production order</option>
                    {prodOrders.map(o => (
                      <option key={o.id} value={o.id}>{o.production_order_no}{o.product_name ? ` — ${o.product_name}` : ''}</option>
                    ))}
                  </select>
                </div>
              </div>
              {projects.length > 0 && (
                <div className="pr-row2">
                  <div className="pr-field">
                    <label>For Project</label>
                    <select value={form.project_id} onChange={e => setF('project_id', e.target.value)}>
                      <option value="">Not for a project (or taken from the order)</option>
                      {projects.map(p => (
                        <option key={p.id} value={p.id}>{p.project_code} — {p.project_name}</option>
                      ))}
                    </select>
                  </div>
                </div>
              )}

              <div className="pr-items-section">
                <div className="pr-items-hd">
                  <span>Items</span>
                  <button className="pr-add-item-btn" onClick={addItem}><Plus size={12} /> Add Item</button>
                </div>
                {form.items.map((item, idx) => (
                  <div key={idx} className="pr-item-row" style={{ flexWrap: 'wrap' }}>
                    <div className="pr-field pr-item-name">
                      <label>{idx === 0 ? 'Item (Item Master)' : ''}</label>
                      <select value={item.item_id} onChange={e => pickItem(idx, e.target.value)}>
                        <option value="">Not in Item Master — describe below</option>
                        {invItems.map(it => <option key={it.id} value={it.id}>{itemLabel(it)}</option>)}
                      </select>
                      {!item.item_id && (
                        <input style={{ marginTop: 6 }} value={item.item_name} onChange={e => setItem(idx, 'item_name', e.target.value)} placeholder="Item description…" />
                      )}
                    </div>
                    <div className="pr-field pr-item-qty">
                      <label>{idx === 0 ? 'Qty' : ''}</label>
                      <input type="number" min="1" value={item.quantity} onChange={e => {
                          const v = parseFloat(e.target.value);
                          setItem(idx, 'quantity', isNaN(v) || v < 0 ? 0 : v);
                        }} />
                    </div>
                    <div className="pr-field pr-item-price">
                      <label>{idx === 0 ? 'Est. Price (₹)' : ''}</label>
                      <input type="number" step="0.01" value={item.expected_price} onChange={e => setItem(idx, 'expected_price', e.target.value)} />
                    </div>
                    <div className="pr-field pr-item-remarks">
                      <label>{idx === 0 ? 'Remarks' : ''}</label>
                      <input value={item.remarks} onChange={e => setItem(idx, 'remarks', e.target.value)} placeholder="Optional…" />
                    </div>
                    {form.items.length > 1 && (
                      <button className="pr-remove-btn" onClick={() => removeItem(idx)} style={{ marginTop: idx === 0 ? 22 : 0 }}><Trash2 size={13} /></button>
                    )}
                  </div>
                ))}
                <div className="pr-total">
                  <span>Estimated Total</span>
                  <strong>{fmt(lineTotal)}</strong>
                </div>
                {/* Warn only — the request can still be saved (owner, 1 Dec 26). */}
                <BudgetCheckNotice department={form.department} prId={editor.mode === 'edit' ? editor.id : undefined}
                  amount={lineTotal} date={form.request_date} style={{ marginTop: 8 }} />
              </div>

              <div className="pr-field">
                <label>Notes</label>
                <textarea rows={3} value={form.notes} onChange={e => setF('notes', e.target.value)} placeholder="Additional notes or justification…" />
              </div>
            </div>
            <div className="pr-drawer-ft">
              <button className="pr-btn-outline" onClick={() => setEditor(null)}>Cancel</button>
              <button className="pr-btn-primary" onClick={handleSave} disabled={submitting}>
                {submitting ? 'Saving…' : editor.mode === 'edit' ? 'Save Changes' : 'Submit Request'}
              </button>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}
