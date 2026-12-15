import { useState, useEffect, useRef, useCallback } from 'react';
import api from '@/services/api/client';
import { PageHero, PageShell } from '@/components/pulse-ui';
import ListFilters, { fmtDate } from '@/features/performance/components/ListFilters';
import { usePickLists, PickSelect } from '@/features/operations/components/OpsPickers';
import ConfirmDialog from '@/components/core/ConfirmDialog';

const PICKS = 'projects,sales_orders,customers,lifecycles';
const lc = v => String(v || '').toLowerCase();
import {
  Plus, X, Shield, AlertTriangle, CheckCircle, Clock, RefreshCw,
  Download, FileWarning, LifeBuoy, Pencil, Trash2,
} from 'lucide-react';

const EMPTY_REG = {
  serial_number: '', product_name: '', customer_name: '',
  warranty_start: '', warranty_end: '', warranty_type: 'Comprehensive',
  coverage_parts: true, coverage_labour: true, coverage_travel: false,
  notes: '', lifecycle_instance_id: '', sales_order_id: '', account_id: '', project_id: '', status: 'Active',
};
const REG_KEYS = Object.keys(EMPTY_REG);

const EMPTY_CLAIM = {
  warranty_registration_id: '', serial_number: '', issue_description: '',
  failure_mode: '', labour_hours: '', claim_value: '',
};

const STATUS_COLOR = {
  Active:   { bg: '#d1fae5', color: '#065f46' },
  Expired:  { bg: '#fee2e2', color: '#991b1b' },
  Voided:   { bg: '#f3f4f6', color: '#6b7280' },
  Open:     { bg: '#dbeafe', color: '#1e40af' },
  approved: { bg: '#d1fae5', color: '#065f46' },
  closed:   { bg: '#f3f4f6', color: '#6b7280' },
  rejected: { bg: '#fee2e2', color: '#991b1b' },
};

const inputStyle = { width: '100%', padding: '9px 12px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, outline: 'none', boxSizing: 'border-box' };
const labelStyle = { display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 4 };

function daysLeft(d) {
  if (!d) return null;
  return Math.ceil((new Date(d) - new Date()) / 86400000);
}

// `projectId` (Projects → Lifecycle) shows this same register filtered to one
// project and links new records to it; `embedded` when mounted inside a hub
// (a nested PageShell's sticky dock otherwise swallows the hub's tab clicks).
export default function WarrantyManagement({ projectId = null, embedded = false } = {}) {
  const projectEmpty = (base) => (projectId ? { ...base, project_id: projectId } : base);
  const [tab,          setTab]          = useState(0);
  const [registrations, setRegistrations] = useState([]);
  const [claims,        setClaims]       = useState([]);
  const [loading,       setLoading]      = useState(false);
  const [showRegForm,   setShowRegForm]  = useState(false);
  const [showClaimForm, setShowClaimForm] = useState(false);
  const [regForm,       setRegForm]      = useState(() => projectEmpty(EMPTY_REG));
  const [claimForm,     setClaimForm]    = useState(EMPTY_CLAIM);
  const [saving,        setSaving]       = useState(false);
  const [search,        setSearch]       = useState('');
  const [claimStatus,   setClaimStatus]  = useState('');
  const [toast,         setToast]        = useState(null);
  const [editingClaim,  setEditingClaim] = useState(null);   // claim being resolved
  const [resolution,    setResolution]   = useState('');
  const [editRegId,     setEditRegId]    = useState(null);   // registration being edited
  const [editClaimId,   setEditClaimId]  = useState(null);   // claim whose details are being corrected
  const [pendingDelete, setPendingDelete] = useState(null);
  const [regStatus,     setRegStatus]    = useState('');
  const [regAccount,    setRegAccount]   = useState('');
  const [claimSearch,   setClaimSearch]  = useState('');
  const lists = usePickLists(PICKS);
  const isMounted = useRef(true);

  useEffect(() => { isMounted.current = true; return () => { isMounted.current = false; }; }, []);

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3500);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [regRes, claimRes] = await Promise.allSettled([
        api.get('/lifecycle/warranty', { params: projectId ? { project_id: projectId } : {} }),
        api.get('/lifecycle/warranty-claims', { params: { ...(claimStatus ? { status: claimStatus } : {}), ...(projectId ? { project_id: projectId } : {}) } }),
      ]);
      if (isMounted.current) {
        setRegistrations(regRes.status === 'fulfilled' ? regRes.value.data : []);
        setClaims(claimRes.status === 'fulfilled' ? claimRes.value.data : []);
      }
    } finally { if (isMounted.current) setLoading(false); }
  }, [claimStatus, projectId]);

  useEffect(() => { load(); }, [load]);

  const handleCreateReg = async () => {
    if (!regForm.serial_number || !regForm.warranty_start || !regForm.warranty_end) {
      showToast('Serial number, warranty start and end dates are required', 'error'); return;
    }
    if (regForm.warranty_end <= regForm.warranty_start) { showToast('Warranty end must be after warranty start', 'error'); return; }
    setSaving(true);
    try {
      const num = v => (v === '' || v == null ? null : Number(v));
      const body = {
        ...regForm,
        account_id: num(regForm.account_id), project_id: num(regForm.project_id),
        lifecycle_instance_id: num(regForm.lifecycle_instance_id), sales_order_id: num(regForm.sales_order_id),
      };
      if (editRegId) {
        await api.put(`/lifecycle/warranty/${editRegId}`, body);
        showToast('Warranty updated');
      } else {
        await api.post('/lifecycle/warranty', body);
        showToast('Warranty registered successfully');
      }
      setShowRegForm(false); setEditRegId(null); setRegForm(projectEmpty(EMPTY_REG)); load();
    } catch (e) { showToast(e.response?.data?.error || 'Failed to save the warranty', 'error'); }
    finally { setSaving(false); }
  };

  const openEditReg = (r) => {
    const f = {};
    for (const k of REG_KEYS) {
      const v = r[k];
      f[k] = typeof EMPTY_REG[k] === 'boolean' ? !!v : v == null ? '' : (k === 'warranty_start' || k === 'warranty_end') ? String(v).slice(0, 10) : String(v);
    }
    setRegForm(f); setEditRegId(r.id); setShowRegForm(true);
  };

  const deleteReg = async () => {
    const id = pendingDelete; setPendingDelete(null);
    try { await api.delete(`/lifecycle/warranty/${id}`); showToast('Warranty removed'); load(); }
    catch (e) { showToast(e.response?.data?.error || 'Could not remove the warranty', 'error'); }
  };

  const handleCreateClaim = async () => {
    if (!claimForm.issue_description) { showToast('Issue description is required', 'error'); return; }
    if (!editClaimId && !claimForm.warranty_registration_id && !claimForm.serial_number) { showToast('Choose the warranty, or give the serial number', 'error'); return; }
    setSaving(true);
    try {
      const body = {
        ...claimForm,
        warranty_registration_id: claimForm.warranty_registration_id ? Number(claimForm.warranty_registration_id) : null,
        labour_hours : claimForm.labour_hours ? Number(claimForm.labour_hours) : 0,
        claim_value  : claimForm.claim_value ? Number(claimForm.claim_value) : 0,
      };
      if (editClaimId) {
        await api.put(`/lifecycle/warranty-claims/${editClaimId}`, body);
        showToast('Claim updated');
      } else {
        await api.post('/lifecycle/warranty-claims', body);
        showToast('Warranty claim submitted');
      }
      setShowClaimForm(false); setEditClaimId(null); setClaimForm(EMPTY_CLAIM); load();
    } catch (e) { showToast(e.response?.data?.error || 'Failed to submit claim', 'error'); }
    finally { setSaving(false); }
  };

  const updateClaim = async (id, status, resolution_notes) => {
    try {
      await api.put(`/lifecycle/warranty-claims/${id}`, { status, resolution_notes });
      showToast(`Claim ${status}`); setEditingClaim(null); load();
    } catch (e) { showToast(e.response?.data?.error || 'Update failed', 'error'); }
  };

  const exportWarranty = async () => {
    try {
      const rows = registrations.map(r => [
        r.warranty_number, r.serial_number, r.product_name, r.customer_name,
        (r.warranty_start || '').slice(0, 10), (r.warranty_end || '').slice(0, 10),
        r.warranty_type, r.status, r.is_expired ? 'Expired' : 'Active',
        r.days_remaining ?? '',
      ].join(','));
      const csv = ['Warranty#,Serial,Product,Customer,Start,End,Type,Status,Computed,Days Remaining', ...rows].join('\n');
      const blob = new Blob([csv], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url;
      a.download = `warranty_${new Date().toISOString().slice(0, 10)}.csv`;
      a.click(); URL.revokeObjectURL(url);
    } catch { showToast('Export failed', 'error'); }
  };

  const filteredRegs = registrations
    .filter(r => !search || [r.serial_number, r.product_name, r.customer_display, r.customer_name, r.warranty_number, r.order_number, r.project_code]
      .some(s => (s || '').toLowerCase().includes(search.toLowerCase())))
    .filter(r => !regAccount || String(r.account_id) === regAccount)
    .filter(r => !regStatus
      || (regStatus === 'expired' ? r.is_expired
        : regStatus === 'expiring' ? (!r.is_expired && r.days_remaining != null && r.days_remaining <= 30)
        : regStatus === 'active' ? (!r.is_expired && lc(r.status) === 'active')
        : lc(r.status) === regStatus));
  const filteredClaims = claims.filter(c => !claimSearch || [c.claim_number, c.serial_number, c.warranty_number, c.customer_name, c.issue_description, c.failure_mode]
    .some(s => (s || '').toLowerCase().includes(claimSearch.toLowerCase())));

  const active  = registrations.filter(r => !r.is_expired).length;
  const expired = registrations.filter(r => r.is_expired).length;
  const expiring30 = registrations.filter(r => !r.is_expired && r.days_remaining !== null && r.days_remaining <= 30).length;
  const openClaims = claims.filter(c => lc(c.status) === 'open').length;

  const today = new Date().toISOString().slice(0, 10);

  return (
    <PageShell embedded={embedded} dock={
      <PageHero
        icon={LifeBuoy}
        eyebrow="Operations"
        title="Warranty Management"
        subtitle="Warranty registrations, claims, and expiry tracking"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={exportWarranty}>
            <Download size={14} /> Export
          </button>
          <button className="plh-cta" onClick={() => { setEditRegId(null); setRegForm(projectEmpty(EMPTY_REG)); setShowRegForm(true); }}>
            <Plus size={15} /> Register Warranty
          </button>
        </>}
      />
    }>
      <ConfirmDialog
        open={!!pendingDelete}
        title="Remove warranty"
        message="Remove this warranty registration? A warranty with claims or an AMC cannot be removed — set it to Void instead."
        confirmLabel="Remove"
        variant="danger"
        onConfirm={deleteReg}
        onCancel={() => setPendingDelete(null)}
      />
      {toast && (
        <div style={{ position: 'fixed', top: 20, right: 24, zIndex: 9999, padding: '10px 18px', borderRadius: 8, fontSize: 13, fontWeight: 600, background: toast.type === 'error' ? '#fee2e2' : '#dcfce7', color: toast.type === 'error' ? '#dc2626' : '#15803d', boxShadow: '0 2px 8px rgba(0,0,0,.12)' }}>
          {toast.msg}
        </div>
      )}


      {/* KPI strip */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 16, marginBottom: 24 }}>
        {[
          { label: 'Active Warranties', value: active, icon: <CheckCircle size={18} color="#10b981" />, bg: '#d1fae5' },
          { label: 'Expired', value: expired, icon: <AlertTriangle size={18} color="#ef4444" />, bg: '#fee2e2' },
          { label: 'Expiring ≤30 days', value: expiring30, icon: <Clock size={18} color="#7c5cf0" />, bg: '#ede9fe' },
          { label: 'Open Claims', value: openClaims, icon: <FileWarning size={18} color="#6366f1" />, bg: '#e0e7ff' },
        ].map(k => (
          <div key={k.label} style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', padding: '16px 20px', display: 'flex', alignItems: 'center', gap: 14 }}>
            <div style={{ background: k.bg, borderRadius: 10, padding: 10 }}>{k.icon}</div>
            <div>
              <div style={{ fontSize: 24, fontWeight: 700, color: '#1f2937' }}>{k.value}</div>
              <div style={{ fontSize: 12, color: '#6b7280' }}>{k.label}</div>
            </div>
          </div>
        ))}
      </div>

      {/* Tabs */}
      <div style={{ display: 'flex', gap: 4, background: '#f0ebff', padding: 4, borderRadius: 10, marginBottom: 20, width: 'fit-content' }}>
        {['Warranty Registrations', 'Claims'].map((t, i) => (
          <button key={i} onClick={() => setTab(i)}
            style={{ padding: '8px 20px', border: 'none', background: tab === i ? '#6B3FDB' : 'transparent', color: tab === i ? '#fff' : '#6b7280', cursor: 'pointer', borderRadius: 8, fontWeight: tab === i ? 600 : 400, fontSize: 14 }}>
            {t}
          </button>
        ))}
      </div>

      {/* ── Tab 0: Registrations ── */}
      {tab === 0 && (
        <div>
          <ListFilters search={search} onSearch={setSearch} placeholder="Search serial, product, customer, order, project…" noun="warranty"
            shown={filteredRegs.length} total={registrations.length} onClear={() => { setSearch(''); setRegStatus(''); setRegAccount(''); }}
            selects={[
              { key: 'status', label: 'Status', allLabel: 'Any status', value: regStatus, onChange: setRegStatus,
                options: [{ value: 'active', label: 'Active' }, { value: 'expiring', label: 'Ending in 30 days' }, { value: 'expired', label: 'Expired' }, { value: 'void', label: 'Void' }] },
              { key: 'customer', label: 'Customer', allLabel: 'All customers', value: regAccount, onChange: setRegAccount, width: 180,
                options: (lists.customers || []).map(c => ({ value: String(c.id), label: c.name })) },
            ]}>
            <button onClick={load} aria-label="Refresh" style={{ padding: '7px 10px', background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, cursor: 'pointer' }}>
              <RefreshCw size={14} color="#9ca3af" />
            </button>
          </ListFilters>

          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', overflow: 'hidden' }}>
            {loading ? (
              <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Loading...</div>
            ) : filteredRegs.length === 0 ? (
              <div style={{ padding: 60, textAlign: 'center', color: '#9ca3af' }}>
                <Shield size={36} color="#d1d5db" style={{ display: 'block', margin: '0 auto 12px' }} />
                <p>No warranty registrations found</p>
                <button onClick={() => setShowRegForm(true)}
                  style={{ padding: '9px 20px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600, marginTop: 8 }}>
                  Register First Warranty
                </button>
              </div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ background: '#f9fafb' }}>
                    {['Warranty #', 'Serial Number', 'Product', 'Customer / order', 'Warranty Period', 'Type', 'Coverage', 'Days Left', 'Status', 'Actions'].map(h => (
                      <th key={h} style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600, color: '#374151', borderBottom: '1px solid #f0f0f4', whiteSpace: 'nowrap', fontSize: 12 }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filteredRegs.map((r, i) => {
                    const dl = r.days_remaining;
                    const dlColor = r.is_expired ? '#ef4444' : dl !== null && dl <= 30 ? '#7c5cf0' : '#10b981';
                    const label = lc(r.status) === 'void' || lc(r.status) === 'voided' ? 'Voided' : r.is_expired ? 'Expired' : 'Active';
                    const sc = STATUS_COLOR[label] || {};
                    return (
                      <tr key={r.id || i} style={{ borderBottom: '1px solid #f9fafb', background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                        <td style={{ padding: '10px 12px', fontWeight: 600, color: '#6B3FDB' }}>{r.warranty_number || `WR-${r.id}`}</td>
                        <td style={{ padding: '10px 12px', fontFamily: 'monospace', color: '#6366f1', fontWeight: 600 }}>{r.serial_number}</td>
                        <td style={{ padding: '10px 12px', fontWeight: 500 }}>{r.product_name}</td>
                        <td style={{ padding: '10px 12px', color: '#374151' }}>
                          <div style={{ fontWeight: 600 }}>{r.customer_display || r.customer_name || '—'}</div>
                          {(r.order_number || r.project_code) && <div style={{ fontSize: 11, color: '#6b7280' }}>{[r.order_number, r.project_code].filter(Boolean).join(' · ')}</div>}
                        </td>
                        <td style={{ padding: '10px 12px', fontSize: 12, color: '#374151', whiteSpace: 'nowrap' }}>
                          <div>{fmtDate(r.warranty_start)}</div>
                          <div style={{ color: '#9ca3af' }}>to {fmtDate(r.warranty_end)}</div>
                        </td>
                        <td style={{ padding: '10px 12px', color: '#6b7280' }}>{r.warranty_type}</td>
                        <td style={{ padding: '10px 12px', fontSize: 11 }}>
                          {r.coverage_parts   && <span style={{ background: '#f0fdf4', color: '#065f46', padding: '1px 6px', borderRadius: 4, marginRight: 3 }}>Parts</span>}
                          {r.coverage_labour  && <span style={{ background: '#eff6ff', color: '#1e40af', padding: '1px 6px', borderRadius: 4, marginRight: 3 }}>Labour</span>}
                          {r.coverage_travel  && <span style={{ background: '#f5f3ff', color: '#5b21b6', padding: '1px 6px', borderRadius: 4 }}>Travel</span>}
                        </td>
                        <td style={{ padding: '10px 12px', fontWeight: 600, color: dlColor, whiteSpace: 'nowrap' }}>
                          {r.is_expired ? 'Expired' : dl !== null ? `${dl}d` : '—'}
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <span style={{ background: sc.bg, color: sc.color, padding: '3px 10px', borderRadius: 20, fontSize: 11, fontWeight: 600 }}>
                            {label}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button onClick={() => { setEditClaimId(null); setClaimForm({ ...EMPTY_CLAIM, warranty_registration_id: String(r.id), serial_number: r.serial_number }); setShowClaimForm(true); }}
                              style={{ padding: '3px 8px', background: '#ede9fe', color: '#6B3FDB', border: 'none', borderRadius: 5, cursor: 'pointer', fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }}>
                              + Claim
                            </button>
                            <button onClick={() => openEditReg(r)} aria-label={`Edit ${r.warranty_number}`}
                              style={{ padding: '3px 8px', background: '#f3f4f6', color: '#374151', border: 'none', borderRadius: 5, cursor: 'pointer', fontSize: 11 }}><Pencil size={11} /> Edit</button>
                            <button onClick={() => setPendingDelete(r.id)} aria-label={`Remove ${r.warranty_number}`}
                              style={{ padding: '3px 8px', background: '#fee2e2', color: '#991b1b', border: 'none', borderRadius: 5, cursor: 'pointer', fontSize: 11 }}><Trash2 size={11} /></button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* ── Tab 1: Claims ── */}
      {tab === 1 && (
        <div>
          <ListFilters search={claimSearch} onSearch={setClaimSearch} placeholder="Search claim, serial, customer, issue…" noun="claim"
            shown={filteredClaims.length} total={claims.length} onClear={() => { setClaimSearch(''); setClaimStatus(''); }}
            selects={[{ key: 'status', label: 'Status', allLabel: 'Any status', value: claimStatus, onChange: setClaimStatus,
              options: ['Open', 'approved', 'closed', 'rejected'].map(v => ({ value: v, label: v[0].toUpperCase() + v.slice(1) })) }]}>
            <button onClick={() => { setEditClaimId(null); setShowClaimForm(true); setClaimForm(EMPTY_CLAIM); }}
              style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '9px 14px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
              <Plus size={14} /> New Claim
            </button>
            <button onClick={load} aria-label="Refresh" style={{ padding: '7px 10px', background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, cursor: 'pointer' }}>
              <RefreshCw size={14} color="#9ca3af" />
            </button>
          </ListFilters>

          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', overflow: 'hidden' }}>
            {filteredClaims.length === 0 ? (
              <div style={{ padding: 60, textAlign: 'center', color: '#9ca3af' }}>
                <FileWarning size={36} color="#d1d5db" style={{ display: 'block', margin: '0 auto 12px' }} />
                <p>{claims.length ? 'No claim matches these filters' : 'No warranty claims yet'}</p>
              </div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ background: '#f9fafb' }}>
                    {['Claim #', 'Serial / Warranty', 'Customer', 'Issue', 'Labour Hrs', 'Claim Value', 'Status', 'Filed', 'Actions'].map(h => (
                      <th key={h} style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600, color: '#374151', borderBottom: '1px solid #f0f0f4', fontSize: 12 }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filteredClaims.map((c, i) => {
                    const st = lc(c.status);
                    const sc = STATUS_COLOR[st === 'open' ? 'Open' : st] || { bg: '#f3f4f6', color: '#6b7280' };
                    return (
                      <tr key={c.id || i} style={{ borderBottom: '1px solid #f9fafb', background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                        <td style={{ padding: '10px 12px', fontWeight: 600, color: '#6B3FDB' }}>{c.claim_number}</td>
                        <td style={{ padding: '10px 12px', fontSize: 12 }}>
                          {c.serial_number && <div style={{ fontFamily: 'monospace', color: '#6366f1', fontWeight: 600 }}>{c.serial_number}</div>}
                          {c.warranty_number && <div style={{ color: '#9ca3af' }}>{c.warranty_number}</div>}
                        </td>
                        <td style={{ padding: '10px 12px', color: '#374151' }}>{c.customer_name || '—'}</td>
                        <td style={{ padding: '10px 12px', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.issue_description}</td>
                        <td style={{ padding: '10px 12px', color: '#374151' }}>{c.labour_hours || 0}h</td>
                        <td style={{ padding: '10px 12px', fontWeight: 600 }}>
                          {c.claim_value > 0 ? `₹${Number(c.claim_value).toLocaleString('en-IN')}` : '—'}
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <span style={{ background: sc.bg, color: sc.color, padding: '3px 10px', borderRadius: 20, fontSize: 11, fontWeight: 600 }}>
                            {c.status}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', color: '#9ca3af', fontSize: 12 }}>
                          {fmtDate(c.created_at)}
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <div style={{ display: 'flex', gap: 4 }}>
                            {st === 'open' && (
                              <>
                                <button onClick={() => { setEditClaimId(c.id); setClaimForm({ warranty_registration_id: c.warranty_registration_id ? String(c.warranty_registration_id) : '', serial_number: c.serial_number || '', issue_description: c.issue_description || '', failure_mode: c.failure_mode || '', labour_hours: c.labour_hours ?? '', claim_value: c.claim_value ?? '' }); setShowClaimForm(true); }}
                                  style={{ padding: '3px 8px', background: '#f3f4f6', color: '#374151', border: 'none', borderRadius: 5, cursor: 'pointer', fontSize: 11 }}>Edit</button>
                                <button onClick={() => updateClaim(c.id, 'approved', '')}
                                  style={{ padding: '3px 8px', background: '#d1fae5', color: '#065f46', border: 'none', borderRadius: 5, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>Approve</button>
                                <button onClick={() => { setResolution(''); setEditingClaim(c); }}
                                  style={{ padding: '3px 8px', background: '#ede9fe', color: '#5b21b6', border: 'none', borderRadius: 5, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>Resolve</button>
                                <button onClick={() => updateClaim(c.id, 'rejected', '')}
                                  style={{ padding: '3px 8px', background: '#fee2e2', color: '#991b1b', border: 'none', borderRadius: 5, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>Reject</button>
                              </>
                            )}
                            {st === 'approved' && (
                              <button onClick={() => { setResolution(''); setEditingClaim(c); }}
                                style={{ padding: '3px 8px', background: '#ede9fe', color: '#6B3FDB', border: 'none', borderRadius: 5, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>Close</button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* ── Register Warranty Modal ── */}
      {showRegForm && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: '#fff', borderRadius: 16, padding: 28, width: 580, maxHeight: '92vh', overflowY: 'auto', boxShadow: '0 20px 60px rgba(0,0,0,.2)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
              <h2 style={{ fontSize: 17, fontWeight: 700, color: '#1f2937', margin: 0 }}>{editRegId ? `Edit ${registrations.find(r => r.id === editRegId)?.warranty_number || 'warranty'}` : 'Register Warranty'}</h2>
              <button onClick={() => { setShowRegForm(false); setEditRegId(null); }} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#9ca3af' }}><X size={20} /></button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 16 }}>
              <div>
                <label style={labelStyle}>Serial Number *</label>
                <input value={regForm.serial_number} onChange={e => setRegForm(r => ({ ...r, serial_number: e.target.value }))} placeholder="e.g. MT-HVDC-001" style={inputStyle} />
              </div>
              <div>
                <label style={labelStyle}>Product Name</label>
                <input value={regForm.product_name} onChange={e => setRegForm(r => ({ ...r, product_name: e.target.value }))} placeholder="Product / equipment name" style={inputStyle} />
              </div>
              <div>
                <label style={labelStyle} htmlFor="wr-acc">Customer</label>
                <PickSelect id="wr-acc" lists={lists} type="customers" value={regForm.account_id} style={inputStyle}
                  onChange={v => setRegForm(r => ({ ...r, account_id: v }))} />
              </div>
              <div>
                <label style={labelStyle} htmlFor="wr-prj">Project</label>
                <PickSelect id="wr-prj" lists={lists} type="projects" value={regForm.project_id} style={inputStyle}
                  onChange={(v, p) => setRegForm(r => ({ ...r, project_id: v, account_id: p?.account_id ? String(p.account_id) : r.account_id }))} />
              </div>
              <div>
                <label style={labelStyle} htmlFor="wr-so">Sales order</label>
                <PickSelect id="wr-so" lists={lists} type="sales_orders" value={regForm.sales_order_id} style={inputStyle}
                  onChange={(v, o) => setRegForm(r => ({ ...r, sales_order_id: v,
                    project_id: o?.project_id ? String(o.project_id) : r.project_id, account_id: o?.account_id ? String(o.account_id) : r.account_id }))} />
              </div>
              <div>
                <label style={labelStyle} htmlFor="wr-lc">Lifecycle</label>
                <PickSelect id="wr-lc" lists={lists} type="lifecycles" value={regForm.lifecycle_instance_id} style={inputStyle}
                  onChange={(v, l) => setRegForm(r => ({ ...r, lifecycle_instance_id: v,
                    project_id: l?.project_id ? String(l.project_id) : r.project_id, sales_order_id: l?.sales_order_id ? String(l.sales_order_id) : r.sales_order_id }))} />
              </div>
              {!regForm.account_id && (
                <div style={{ gridColumn: '1/-1' }}>
                  <label style={labelStyle}>Customer name (not in the customer list)</label>
                  <input value={regForm.customer_name} onChange={e => setRegForm(r => ({ ...r, customer_name: e.target.value }))} placeholder="Customer / site" style={inputStyle} />
                </div>
              )}
              <div>
                <label style={labelStyle}>Warranty Start *</label>
                <input type="date" value={regForm.warranty_start} onChange={e => setRegForm(r => ({ ...r, warranty_start: e.target.value }))} style={inputStyle} />
              </div>
              <div>
                <label style={labelStyle}>Warranty End *</label>
                <input type="date" value={regForm.warranty_end} onChange={e => setRegForm(r => ({ ...r, warranty_end: e.target.value }))} style={inputStyle} />
              </div>
              <div>
                <label style={labelStyle}>Warranty Type</label>
                <select value={regForm.warranty_type} onChange={e => setRegForm(r => ({ ...r, warranty_type: e.target.value }))} style={inputStyle}>
                  {/* A stored type outside this list still shows, so saving never changes it silently. */}
                  {[...new Set(['Comprehensive','Parts Only','Labour Only','Limited', regForm.warranty_type].filter(Boolean))].map(t => <option key={t}>{t}</option>)}
                </select>
              </div>
              <div>
                <label style={labelStyle}>Status</label>
                <select value={regForm.status || 'Active'} onChange={e => setRegForm(r => ({ ...r, status: e.target.value }))} style={inputStyle}>
                  <option value="Active">Active</option>
                  <option value="Void">Void</option>
                </select>
              </div>
              <div style={{ gridColumn: '1/-1' }}>
                <label style={labelStyle}>Coverage</label>
                <div style={{ display: 'flex', gap: 16 }}>
                  {[['coverage_parts','Parts'],['coverage_labour','Labour'],['coverage_travel','Travel']].map(([k, label]) => (
                    <label key={k} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                      <input type="checkbox" checked={regForm[k]} onChange={e => setRegForm(r => ({ ...r, [k]: e.target.checked }))}
                        style={{ width: 15, height: 15, accentColor: '#6B3FDB' }} />
                      {label}
                    </label>
                  ))}
                </div>
              </div>
              <div style={{ gridColumn: '1/-1' }}>
                <label style={labelStyle}>Notes</label>
                <textarea value={regForm.notes} onChange={e => setRegForm(r => ({ ...r, notes: e.target.value }))} rows={2}
                  placeholder="Warranty terms, exclusions, notes..." style={{ ...inputStyle, resize: 'none' }} />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => { setShowRegForm(false); setEditRegId(null); }} style={{ padding: '9px 18px', border: '1px solid #e5e7eb', borderRadius: 8, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Cancel</button>
              <button onClick={handleCreateReg} disabled={saving}
                style={{ padding: '9px 18px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600, opacity: saving ? 0.6 : 1 }}>
                {saving ? 'Saving…' : editRegId ? 'Save changes' : 'Register Warranty'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── New Claim Modal ── */}
      {showClaimForm && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: '#fff', borderRadius: 16, padding: 28, width: 520, maxHeight: '90vh', overflowY: 'auto', boxShadow: '0 20px 60px rgba(0,0,0,.2)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
              <h2 style={{ fontSize: 17, fontWeight: 700, color: '#1f2937', margin: 0 }}>{editClaimId ? 'Edit warranty claim' : 'Submit Warranty Claim'}</h2>
              <button onClick={() => { setShowClaimForm(false); setEditClaimId(null); }} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#9ca3af' }}><X size={20} /></button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 16 }}>
              <div>
                <label style={labelStyle}>Warranty Registration</label>
                <select value={claimForm.warranty_registration_id} disabled={!!editClaimId} onChange={e => { const w = registrations.find(r => String(r.id) === e.target.value); setClaimForm(c => ({ ...c, warranty_registration_id: e.target.value, serial_number: w?.serial_number || c.serial_number })); }} style={inputStyle}>
                  <option value="">Select warranty…</option>
                  {registrations.map(r => <option key={r.id} value={r.id}>{r.warranty_number} — {r.serial_number}</option>)}
                </select>
              </div>
              <div>
                <label style={labelStyle}>Serial Number</label>
                <input value={claimForm.serial_number} onChange={e => setClaimForm(c => ({ ...c, serial_number: e.target.value }))} placeholder="If not linked above" style={inputStyle} />
              </div>
              <div style={{ gridColumn: '1/-1' }}>
                <label style={labelStyle}>Issue Description *</label>
                <textarea value={claimForm.issue_description} onChange={e => setClaimForm(c => ({ ...c, issue_description: e.target.value }))} rows={3}
                  placeholder="Describe the defect or issue in detail..." style={{ ...inputStyle, resize: 'none' }} />
              </div>
              <div>
                <label style={labelStyle}>Failure Mode</label>
                <input value={claimForm.failure_mode} onChange={e => setClaimForm(c => ({ ...c, failure_mode: e.target.value }))} placeholder="Component, root cause" style={inputStyle} />
              </div>
              <div>
                <label style={labelStyle}>Labour Hours</label>
                <input type="number" step="0.5" value={claimForm.labour_hours} onChange={e => setClaimForm(c => ({ ...c, labour_hours: e.target.value }))} placeholder="0" style={inputStyle} />
              </div>
              <div>
                <label style={labelStyle}>Claim Value (₹)</label>
                <input type="number" value={claimForm.claim_value} onChange={e => setClaimForm(c => ({ ...c, claim_value: e.target.value }))} placeholder="0" style={inputStyle} />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => setShowClaimForm(false)} style={{ padding: '9px 18px', border: '1px solid #e5e7eb', borderRadius: 8, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Cancel</button>
              <button onClick={handleCreateClaim} disabled={saving}
                style={{ padding: '9px 18px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600, opacity: saving ? 0.6 : 1 }}>
                {saving ? 'Saving…' : editClaimId ? 'Save changes' : 'Submit Claim'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Resolve Claim Modal ── */}
      {editingClaim && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1001, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: '#fff', borderRadius: 16, padding: 28, width: 440, boxShadow: '0 20px 60px rgba(0,0,0,.2)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
              <h2 style={{ fontSize: 17, fontWeight: 700, color: '#1f2937', margin: 0 }}>Resolve Claim — {editingClaim.claim_number}</h2>
              <button onClick={() => setEditingClaim(null)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#9ca3af' }}><X size={20} /></button>
            </div>
            <label style={labelStyle}>Resolution Notes</label>
            <textarea id="res-notes" rows={4} value={resolution} onChange={e => setResolution(e.target.value)} placeholder="What was done to resolve the claim..."
              style={{ ...inputStyle, resize: 'none', marginBottom: 16 }} />
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button onClick={() => setEditingClaim(null)} style={{ padding: '9px 18px', border: '1px solid #e5e7eb', borderRadius: 8, background: '#fff', cursor: 'pointer', fontSize: 13 }}>Cancel</button>
              <button onClick={() => updateClaim(editingClaim.id, 'closed', resolution)}
                style={{ padding: '9px 18px', background: '#10b981', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
                Mark Closed
              </button>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}
