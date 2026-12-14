import { useState, useEffect, useCallback } from 'react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { PageHero, PageShell } from '@/components/pulse-ui';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import {
  RefreshCw, Plus, X, TrendingUp, Users, IndianRupee, AlertCircle,
  ShoppingCart, Search, Download,
} from 'lucide-react';

const STATUS_TABS = ['all','active','paused','cancelled','expired'];
const STATUS_LABEL = { all:'All', active:'Active', paused:'Paused', cancelled:'Cancelled', expired:'Expired' };
const STATUS_COLOR = {
  active:    { bg:'#d1fae5', color:'#065f46' },
  paused:    { bg:'#ede9fe', color:'#5b21b6' },
  cancelled: { bg:'#fee2e2', color:'#991b1b' },
  expired:   { bg:'#f3f4f6', color:'#6b7280' },
};
const CYCLES = ['monthly','quarterly','annual'];

function fmtL(n) {
  const v = parseFloat(n) || 0;
  if (v >= 10000000) return `₹${(v / 10000000).toFixed(2)} Cr`;
  if (v >= 100000)   return `₹${(v / 100000).toFixed(2)} L`;
  return `₹${Math.round(v).toLocaleString('en-IN')}`;
}

const EMPTY = { customer_id:'', plan_name:'', amount:'', currency:'INR', billing_cycle:'monthly', start_date:'', next_billing_date:'', auto_renew:true };

function KPICard({ icon: Icon, label, value, color }) {
  return (
    <div style={{ background:'#fff', borderRadius:12, padding:'16px 20px', border:'1px solid #f0f0f4', display:'flex', alignItems:'center', gap:14, flex:1, minWidth:160 }}>
      <div style={{ width:42, height:42, borderRadius:10, background: color + '18', display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0 }}>
        <Icon size={20} color={color}/>
      </div>
      <div>
        <p style={{ fontSize:12, color:'#9ca3af', margin:0, fontWeight:500 }}>{label}</p>
        <p style={{ fontSize:18, fontWeight:700, color:'#1f2937', margin:'2px 0 0' }}>{value}</p>
      </div>
    </div>
  );
}

export default function Subscriptions() {
  const toast = useToast();
  const { readOnly } = usePageAccess();
  const [editingId, setEditingId] = useState(null);   // edit (9 Dec 26)
  const [subs,      setSubs]      = useState([]);
  const [stats,     setStats]     = useState({ total:0, active:0, paused:0, cancelled:0, expired:0, mrr:0, arr:0, churn_count:0 });
  const [customers, setCustomers] = useState([]);
  const [loading,   setLoading]   = useState(true);
  const [activeTab, setActiveTab] = useState('all');
  const [search,    setSearch]    = useState('');
  const [showForm,  setShowForm]  = useState(false);
  const [form,      setForm]      = useState(EMPTY);
  const [saving,    setSaving]    = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    const tab = activeTab === 'all' ? undefined : activeTab;
    Promise.all([
      api.get('/sales/subscriptions', { params: { limit:200, status: tab } }),
      api.get('/sales/subscriptions/stats'),
    ])
      .then(([subsRes, statsRes]) => {
        setSubs(Array.isArray(subsRes.data) ? subsRes.data : []);
        setStats(statsRes.data || { total:0, active:0, paused:0, cancelled:0, expired:0, mrr:0, arr:0, churn_count:0 });
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [activeTab]);

  useEffect(() => { load(); }, [load]);

  // Customer picker sources the real customer master (parties, type=customer)
  // — same source Quotations/Sales Orders already use — so a subscription
  // links to a real customer_id instead of a free-text name with no FK.
  useEffect(() => {
    api.get('/finance/parties', { params: { type: 'customer' } })
      .then(r => setCustomers(Array.isArray(r.data) ? r.data : []))
      .catch(() => {});
  }, []);

  async function handleSave(e) {
    e.preventDefault();
    if (!form.customer_id || !form.plan_name || form.amount === '' || !form.start_date) return;
    setSaving(true);
    try {
      if (editingId) {
        await api.put(`/sales/subscriptions/${editingId}`, { ...form, amount: Number(form.amount), end_date: form.end_date || null });
        toast.success('Subscription saved');
      } else {
        await api.post('/sales/subscriptions', { ...form, amount: Number(form.amount) });
        toast.success('Subscription created');
      }
      setShowForm(false);
      setEditingId(null);
      setForm(EMPTY);
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to save subscription');
    } finally { setSaving(false); }
  }

  function openEdit(s) {
    const day = v => (v ? String(v).slice(0, 10) : '');
    setForm({ customer_id: s.customer_id || '', plan_name: s.plan_name || '', amount: s.amount ?? '', currency: s.currency || 'INR',
      billing_cycle: s.billing_cycle || 'monthly', start_date: day(s.start_date), next_billing_date: day(s.next_billing_date),
      end_date: day(s.end_date), auto_renew: s.auto_renew !== false });
    setEditingId(s.id);
    setShowForm(true);
  }

  function exportCsv() {
    const cell = v => { const t = v == null ? '' : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const head = ['Customer', 'Plan', 'Amount', 'Cycle', 'Status', 'Start', 'Next billing', 'End', 'Auto-renew'];
    const rows = visibleSubs.map(s => [s.customer_name, s.plan_name, s.amount, s.billing_cycle, s.status,
      String(s.start_date || '').slice(0, 10), String(s.next_billing_date || '').slice(0, 10), String(s.end_date || '').slice(0, 10), s.auto_renew ? 'Yes' : 'No']);
    const blob = new Blob([[head, ...rows].map(r => r.map(cell).join(',')).join('\n')], { type: 'text/csv' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `subscriptions-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  async function handleAction(id, action) {
    try {
      await api.patch(`/sales/subscriptions/${id}/${action}`);
      const done = { pause: 'paused', resume: 'resumed', renew: 'renewed — invoice raised', cancel: 'cancelled' }[action] || `${action}d`;
      toast.success(`Subscription ${done}`);
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || `Failed to ${action}`);
    }
  }

  // Status is filtered server-side (the chips below); this narrows the returned
  // page by customer or plan name.
  const q = search.trim().toLowerCase();
  const visibleSubs = !q ? subs : subs.filter(s =>
    [s.customer_name, s.plan_name, s.billing_cycle].some(v => (v ?? '').toString().toLowerCase().includes(q))
  );

  return (
    <PageShell dock={
      <PageHero
        icon={ShoppingCart}
        eyebrow="Sales"
        title="Subscriptions"
        actions={<>
          <button className="plh-cta plh-cta--ghost" onClick={exportCsv} title="Download the subscriptions shown as CSV"><Download size={14}/> CSV</button>
          {!readOnly && <button className="plh-cta" onClick={() => { setEditingId(null); setForm(EMPTY); setShowForm(true); }}>
            <Plus size={15}/> New Subscription
          </button>}
        </>}
      />
    }>
      {readOnly && <ReadOnlyBanner />}
      <p style={{ fontSize:12, color:'#6b7280', margin:'0 0 12px' }}>
        Auto-renew raises the next invoice (with GST) by itself on the due date, when the amount is within the renewal approval limit.
        Larger amounts, and anything overdue by more than a week, wait for someone to press Renew.
      </p>


      {/* KPI cards */}
      <div style={{ display:'flex', gap:12, marginBottom:20, flexWrap:'wrap' }}>
        <KPICard icon={Users}       label="Active"        value={stats.active}             color="#10b981"/>
        <KPICard icon={IndianRupee} label="MRR"           value={fmtL(stats.mrr)}          color="#6B3FDB"/>
        <KPICard icon={TrendingUp}  label="ARR"           value={fmtL(stats.arr)}          color="#3b82f6"/>
        <KPICard icon={AlertCircle} label="Churned (mo.)" value={stats.churn_count || 0}   color="#ef4444"/>
      </div>

      {/* Search + status filter */}
      <div style={{ display:'flex', alignItems:'center', gap:8, marginBottom:12, background:'#fff', border:'1px solid #f0f0f4', borderRadius:8, padding:'0 10px', maxWidth:380 }}>
        <Search size={14} color="#9ca3af"/>
        <input
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search customer, plan or cycle…"
          style={{ flex:1, border:'none', outline:'none', padding:'9px 0', fontSize:13, background:'transparent' }}
        />
        {search && (
          <button onClick={() => setSearch('')} title="Clear search" aria-label="Clear search"
            style={{ border:'none', background:'transparent', cursor:'pointer', display:'flex', padding:2 }}>
            <X size={12} color="#9ca3af"/>
          </button>
        )}
      </div>

      <div style={{ display:'flex', gap:6, marginBottom:16, flexWrap:'wrap' }}>
        {STATUS_TABS.map(tab => {
          const countMap = { all: stats.total, active: stats.active, paused: stats.paused, cancelled: stats.cancelled, expired: stats.expired };
          const count = countMap[tab] ?? 0;
          return (
            <button key={tab} onClick={() => setActiveTab(tab)}
              style={{ padding:'5px 14px', borderRadius:20, fontSize:12, fontWeight:600, cursor:'pointer', border:'none',
                background: activeTab === tab ? '#6B3FDB' : '#f3f4f6',
                color:      activeTab === tab ? '#fff'    : '#374151' }}>
              {STATUS_LABEL[tab]} ({count})
            </button>
          );
        })}
      </div>

      {/* Table */}
      <div style={{ background:'#fff', borderRadius:12, border:'1px solid #f0f0f4', overflow:'hidden' }}>
        {loading ? (
          <div style={{ padding:40, textAlign:'center', color:'#9ca3af' }}>Loading...</div>
        ) : visibleSubs.length === 0 ? (
          <div style={{ padding:60, textAlign:'center', color:'#9ca3af' }}>
            <RefreshCw size={36} color="#d1d5db" style={{ display:'block', margin:'0 auto 12px' }}/>
            <p>{subs.length === 0
              ? 'No subscriptions found. Click "+ New Subscription" to create one.'
              : 'No subscriptions match your search.'}</p>
          </div>
        ) : (
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
            <thead>
              <tr style={{ background:'#f9fafb' }}>
                {['Customer','Plan','Amount','Cycle','Status','Next Billing','Actions'].map(h => (
                  <th key={h} style={{ padding:'10px 16px', textAlign:'left', fontWeight:600, color:'#374151', borderBottom:'1px solid #f0f0f4' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visibleSubs.map((s, i) => {
                const sc = STATUS_COLOR[s.status] || STATUS_COLOR.active;
                return (
                  <tr key={s.id || i} style={{ borderBottom:'1px solid #f9fafb', background: i % 2 === 0 ? '#fff' : '#fafafa' }}>
                    <td style={{ padding:'10px 16px', fontWeight:500, color:'#1f2937' }}>{s.customer_name || '—'}</td>
                    <td style={{ padding:'10px 16px', color:'#374151' }}>{s.plan_name || '—'}</td>
                    <td style={{ padding:'10px 16px', fontWeight:600, color:'#10b981' }}>{fmtL(s.amount)}</td>
                    <td style={{ padding:'10px 16px', color:'#6b7280', textTransform:'capitalize' }}>{s.billing_cycle || 'monthly'}</td>
                    <td style={{ padding:'10px 16px' }}>
                      <span style={{ background: sc.bg, color: sc.color, padding:'3px 10px', borderRadius:20, fontSize:11, fontWeight:600, textTransform:'capitalize' }}>{s.status || 'active'}</span>
                    </td>
                    <td style={{ padding:'10px 16px', color:'#374151' }}>{(s.next_billing_date || s.end_date || '—').toString().slice(0, 10)}</td>
                    <td style={{ padding:'10px 16px' }}>
                      <div style={{ display:'flex', gap:6, flexWrap:'wrap' }}>
                        {!readOnly && s.status !== 'cancelled' && (
                          <button onClick={() => openEdit(s)}
                            style={{ padding:'4px 10px', fontSize:11, fontWeight:600, background:'#f3f4f6', color:'#374151', border:'none', borderRadius:6, cursor:'pointer' }}>Edit</button>
                        )}
                        {!readOnly && s.status === 'active' && (
                          <button onClick={() => handleAction(s.id, 'renew')} title="Raise the invoice for the next cycle and move the billing date on"
                            style={{ padding:'4px 10px', fontSize:11, fontWeight:600, background:'#d1fae5', color:'#065f46', border:'none', borderRadius:6, cursor:'pointer' }}>Renew</button>
                        )}
                        {!readOnly && s.status === 'active' && (
                          <button onClick={() => handleAction(s.id, 'pause')}
                            style={{ padding:'4px 10px', fontSize:11, fontWeight:600, background:'#ede9fe', color:'#5b21b6', border:'none', borderRadius:6, cursor:'pointer' }}>Pause</button>
                        )}
                        {!readOnly && s.status === 'paused' && (
                          <button onClick={() => handleAction(s.id, 'resume')} title="Carry on without a new invoice"
                            style={{ padding:'4px 10px', fontSize:11, fontWeight:600, background:'#d1fae5', color:'#065f46', border:'none', borderRadius:6, cursor:'pointer' }}>Resume</button>
                        )}
                        {!readOnly && ['active','paused'].includes(s.status) && (
                          <button onClick={() => handleAction(s.id, 'cancel')}
                            style={{ padding:'4px 10px', fontSize:11, fontWeight:600, background:'#fee2e2', color:'#991b1b', border:'none', borderRadius:6, cursor:'pointer' }}>Cancel</button>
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

      {/* New Subscription modal */}
      {showForm && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.45)', zIndex:1000, display:'flex', alignItems:'center', justifyContent:'center' }}>
          <div style={{ background:'#fff', borderRadius:16, padding:28, width:460, maxHeight:'90vh', overflowY:'auto', boxShadow:'0 8px 32px rgba(0,0,0,.18)' }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:20 }}>
              <h3 style={{ margin:0, fontSize:16, fontWeight:700, color:'#1f2937' }}>{editingId ? 'Edit Subscription' : 'New Subscription'}</h3>
              <button onClick={() => { setShowForm(false); setEditingId(null); }} style={{ background:'none', border:'none', cursor:'pointer', color:'#6b7280' }}><X size={18}/></button>
            </div>
            <form onSubmit={handleSave} style={{ display:'flex', flexDirection:'column', gap:14 }}>
              <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:12 }}>
                <div style={{ gridColumn:'1/-1' }}>
                  <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Customer *</label>
                  <select required value={form.customer_id} onChange={e => setForm(f => ({...f, customer_id: e.target.value}))}
                    style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', background:'#fff', boxSizing:'border-box' }}>
                    <option value="">Select customer…</option>
                    {customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <div>
                  <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Plan Name *</label>
                  <input required value={form.plan_name} onChange={e => setForm(f => ({...f, plan_name: e.target.value}))}
                    placeholder="e.g. Enterprise Pro"
                    style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
                </div>
                <div>
                  <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Amount (₹) *</label>
                  <input required type="number" min="0" step="0.01" value={form.amount} onChange={e => setForm(f => ({...f, amount: e.target.value}))}
                    placeholder="0.00"
                    style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
                </div>
                <div>
                  <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Billing Cycle</label>
                  <select value={form.billing_cycle} onChange={e => setForm(f => ({...f, billing_cycle: e.target.value}))}
                    style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', background:'#fff', boxSizing:'border-box' }}>
                    {CYCLES.map(c => <option key={c} value={c} style={{ textTransform:'capitalize' }}>{c.charAt(0).toUpperCase() + c.slice(1)}</option>)}
                  </select>
                </div>
                <div>
                  <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Start Date *</label>
                  <input required type="date" value={form.start_date} onChange={e => setForm(f => ({...f, start_date: e.target.value}))}
                    style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
                </div>
                <div>
                  <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>Next Billing Date</label>
                  <input type="date" value={form.next_billing_date} onChange={e => setForm(f => ({...f, next_billing_date: e.target.value}))}
                    style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
                </div>
                {editingId && (
                  <div>
                    <label style={{ fontSize:12, fontWeight:600, color:'#374151', display:'block', marginBottom:4 }}>End Date</label>
                    <input type="date" value={form.end_date || ''} onChange={e => setForm(f => ({...f, end_date: e.target.value}))}
                      style={{ width:'100%', padding:'8px 12px', border:'1px solid #e5e7eb', borderRadius:8, fontSize:13, outline:'none', boxSizing:'border-box' }}/>
                  </div>
                )}
                <div style={{ gridColumn:'1/-1', display:'flex', alignItems:'center', gap:8 }}>
                  <input type="checkbox" id="auto_renew" checked={form.auto_renew} onChange={e => setForm(f => ({...f, auto_renew: e.target.checked}))}/>
                  <label htmlFor="auto_renew" style={{ fontSize:13, color:'#374151', cursor:'pointer' }}>Auto-renew</label>
                </div>
              </div>
              <div style={{ display:'flex', gap:10, justifyContent:'flex-end', marginTop:4 }}>
                <button type="button" onClick={() => { setShowForm(false); setEditingId(null); }}
                  style={{ padding:'8px 18px', background:'#f5f5f5', border:'1px solid #e0e0e0', borderRadius:8, cursor:'pointer', fontSize:13 }}>Cancel</button>
                <button type="submit" disabled={saving}
                  style={{ padding:'8px 20px', background:'#6B3FDB', color:'#fff', border:'none', borderRadius:8, cursor: saving ? 'not-allowed' : 'pointer', fontWeight:600, fontSize:13, opacity: saving ? 0.7 : 1 }}>
                  {saving ? 'Saving...' : editingId ? 'Save' : 'Create'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </PageShell>
  );
}
