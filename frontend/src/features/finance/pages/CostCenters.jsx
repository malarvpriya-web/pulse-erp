import { useState, useEffect } from 'react';
import {
  PlusCircle, Edit2, Trash2, TrendingUp, TrendingDown, BarChart2,
  ChevronRight, IndianRupee,
} from 'lucide-react';
import api from '@/services/api/client';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { PageHero, PageShell } from '@/components/pulse-ui';

const fmt = v => `₹${parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

export default function CostCenters({ embedded = false }) {
  const [centers, setCenters] = useState([]);
  const [plSummary, setPlSummary] = useState([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState({ open: false, editing: null, code: '', name: '', description: '', parent_id: '', category: '', department: '' });
  const [error, setError] = useState('');
  const [departments, setDepartments] = useState([]);
  useEffect(() => {
    api.get('/admin/config/departments')
      .then(r => setDepartments(Array.isArray(r.data) ? r.data.map(d => d.name || d) : []))
      .catch(() => setDepartments([]));
  }, []);
  // The P&L Summary tab was merged into the list (FY net column) — 2 Dec 26.
  const [q, setQ] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [pendingDel, setPendingDel] = useState(null);

  useEffect(() => { loadAll(); }, []);

  async function loadAll() {
    setLoading(true);
    try {
      const [ccRes, plRes] = await Promise.allSettled([
        api.get('/finance/cost-centers'),
        api.get('/finance/cost-centers/pl-summary'),
      ]);
      if (ccRes.status === 'fulfilled') setCenters(ccRes.value.data || []);
      if (plRes.status === 'fulfilled') setPlSummary(plRes.value.data?.cost_centers || []);
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }

  function openCreate() {
    setForm({ open: true, editing: null, code: '', name: '', description: '', parent_id: '', category: '', department: '' });
  }

  // Deactivate / reactivate. The delete guard tells people to deactivate a
  // centre that is in use, but the page had no way to (1 Dec 26).
  async function toggleActive(cc) {
    setError('');
    try {
      await api.put(`/finance/cost-centers/${cc.id}`, {
        name: cc.name, description: cc.description, parent_id: cc.parent_id || null,
        category: cc.category, department: cc.department, is_active: !cc.is_active,
      });
      loadAll();
    } catch (e) { setError(e.response?.data?.error || e.message); }
  }

  function openEdit(cc) {
    setForm({ open: true, editing: cc.id, is_active: cc.is_active !== false, code: cc.code, name: cc.name, description: cc.description || '', parent_id: cc.parent_id || '', category: cc.category || '', department: cc.department || '' });
  }

  async function save() {
    setError('');
    try {
      if (form.editing) {
        // is_active is sent so an edit no longer silently reactivates a centre.
        await api.put(`/finance/cost-centers/${form.editing}`, { name: form.name, description: form.description, parent_id: form.parent_id || null, category: form.category, department: form.department, is_active: form.is_active !== false });
      } else {
        await api.post('/finance/cost-centers', { code: form.code, name: form.name, description: form.description, parent_id: form.parent_id || null, category: form.category, department: form.department });
      }
      setForm({ open: false });
      loadAll();
    } catch (e) {
      setError(e.response?.data?.error || e.message);
    }
  }

  async function del() {
    if (!pendingDel) return;
    const id = pendingDel;
    setPendingDel(null);
    try {
      await api.delete(`/finance/cost-centers/${id}`);
      loadAll();
    } catch (e) {
      setError(e.response?.data?.error || e.message);
    }
  }

  const fyNet = Object.fromEntries(plSummary.map(r => [r.id, r.net_profit]));
  const needle = q.trim().toLowerCase();
  const shownCenters = centers.filter(cc => (showInactive || cc.is_active !== false)
    && (!needle || [cc.code, cc.name, cc.department, cc.category].some(v => String(v || '').toLowerCase().includes(needle))));

  return (
    <PageShell embedded={embedded} dock={
      <PageHero
        icon={IndianRupee}
        eyebrow="Finance"
        title="Cost Centers"
        subtitle="Manage cost centers for departmental P&L reporting"
        actions={<button className="plh-cta" onClick={openCreate}>
          <PlusCircle size={15}/> Add Cost Center
        </button>}
      />
    }>

      <ConfirmDialog
        open={!!pendingDel}
        title="Delete Cost Center"
        message="Delete this cost center? This cannot be undone."
        confirmLabel="Delete"
        variant="danger"
        onConfirm={del}
        onCancel={() => setPendingDel(null)}
      />

      {error && <div style={{ background: '#fee2e2', color: '#dc2626', padding: '10px 14px', borderRadius: 8, marginBottom: 14, fontSize: 13 }}>{error}</div>}

      <div style={{ display: 'flex', gap: 10, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search code, name or department…" aria-label="Search cost centres"
          style={{ border: '1px solid #e5e7eb', borderRadius: 8, padding: '7px 10px', fontSize: 13, width: 260 }} />
        <label style={{ fontSize: 13, color: '#374151', display: 'flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={showInactive} onChange={e => setShowInactive(e.target.checked)} /> Show inactive
        </label>
        <span style={{ fontSize: 12, color: '#6b7280' }}>
          Each department has its own cost centre. Full profit &amp; loss by cost centre:{' '}
          <a href="/FinanceReports?tab=pl" style={{ color: '#6B3FDB' }}>Financial Reports → Profit &amp; Loss</a> (Cost centre filter).
        </span>
      </div>

      {loading ? (
        <div style={{ textAlign: 'center', padding: 40, color: '#9ca3af' }}>Loading…</div>
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr style={{ background: '#f9fafb' }}>
              <th style={{ padding: '10px 12px', textAlign: 'left', borderBottom: '1px solid #e5e7eb' }}>Code</th>
              <th style={{ padding: '10px 12px', textAlign: 'left', borderBottom: '1px solid #e5e7eb' }}>Name</th>
              <th style={{ padding: '10px 12px', textAlign: 'left', borderBottom: '1px solid #e5e7eb' }}>Category</th>
              <th style={{ padding: '10px 12px', textAlign: 'left', borderBottom: '1px solid #e5e7eb' }}>Department</th>
              <th style={{ padding: '10px 12px', textAlign: 'left', borderBottom: '1px solid #e5e7eb' }}>Description</th>
              <th style={{ padding: '10px 12px', textAlign: 'right', borderBottom: '1px solid #e5e7eb' }} title="Income minus expense posted to this centre this month">This month</th>
              <th style={{ padding: '10px 12px', textAlign: 'right', borderBottom: '1px solid #e5e7eb' }} title="Income minus expense posted to this centre this financial year">This year</th>
              <th style={{ padding: '10px 12px', textAlign: 'left', borderBottom: '1px solid #e5e7eb' }}>Status</th>
              <th style={{ padding: '10px 12px', textAlign: 'center', borderBottom: '1px solid #e5e7eb' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {shownCenters.length === 0 ? (
              <tr><td colSpan={9} style={{ padding: 32, textAlign: 'center', color: '#9ca3af' }}>No cost centres yet. Add one, then pick it on journal lines, budgets and purchase orders.</td></tr>
            ) : shownCenters.map(cc => (
              <tr key={cc.id} style={{ borderBottom: '1px solid #f3f4f6', opacity: cc.is_active === false ? 0.55 : 1 }}>
                <td style={{ padding: '10px 12px', fontFamily: 'monospace', fontWeight: 600, color: '#6B3FDB' }}>{cc.code}</td>
                <td style={{ padding: '10px 12px', fontWeight: 500 }}>{cc.name}</td>
                <td style={{ padding: '10px 12px', color: '#6b7280' }}>{cc.category || '—'}</td>
                <td style={{ padding: '10px 12px', color: '#6b7280' }}>{cc.department || '—'}</td>
                <td style={{ padding: '10px 12px', color: '#6b7280' }}>{cc.description || '—'}</td>
                <td style={{ padding: '10px 12px', textAlign: 'right', color: parseFloat(cc.mtd_net || 0) >= 0 ? '#059669' : '#dc2626', fontWeight: 500 }}>
                  {fmt(cc.mtd_net)}
                </td>
                <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 600, color: parseFloat(fyNet[cc.id] || 0) >= 0 ? '#059669' : '#dc2626' }}>
                  {fmt(fyNet[cc.id] || 0)}
                </td>
                <td style={{ padding: '10px 12px' }}>
                  <button onClick={() => toggleActive(cc)} title={cc.is_active === false ? 'Reactivate' : 'Deactivate'}
                    style={{ padding: '2px 10px', borderRadius: 12, border: 'none', cursor: 'pointer', fontSize: 12, fontWeight: 600,
                      background: cc.is_active === false ? '#f3f4f6' : '#dcfce7', color: cc.is_active === false ? '#6b7280' : '#16a34a' }}>
                    {cc.is_active === false ? 'Inactive' : 'Active'}
                  </button>
                </td>
                <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                  <button onClick={() => openEdit(cc)}
                    style={{ padding: '4px 8px', marginRight: 6, background: '#f5f3ff', color: '#6B3FDB', border: 'none', borderRadius: 4, cursor: 'pointer' }}>
                    <Edit2 size={13}/>
                  </button>
                  <button onClick={() => setPendingDel(cc.id)}
                    style={{ padding: '4px 8px', background: '#fef2f2', color: '#ef4444', border: 'none', borderRadius: 4, cursor: 'pointer' }}>
                    <Trash2 size={13}/>
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {form.open && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}
          onClick={() => setForm({ open: false })}>
          <div style={{ background: '#fff', padding: 28, borderRadius: 12, width: 420, boxShadow: '0 20px 60px rgba(0,0,0,0.2)' }}
            onClick={e => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 20px', fontSize: 16 }}>{form.editing ? 'Edit' : 'Add'} Cost Center</h3>
            {error && <div style={{ background: '#fee2e2', color: '#dc2626', padding: 10, borderRadius: 6, marginBottom: 12, fontSize: 12 }}>{error}</div>}
            {!form.editing && (
              <div style={{ marginBottom: 14 }}>
                <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Code *</label>
                <input value={form.code} onChange={e => setForm(p => ({ ...p, code: e.target.value }))}
                  placeholder="e.g. CC-MFG" style={{ width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box' }}/>
              </div>
            )}
            <div style={{ marginBottom: 14 }}>
              <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Name *</label>
              <input value={form.name} onChange={e => setForm(p => ({ ...p, name: e.target.value }))}
                placeholder="e.g. Manufacturing" style={{ width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box' }}/>
            </div>
            <div style={{ marginBottom: 14 }}>
              <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Description</label>
              <input value={form.description} onChange={e => setForm(p => ({ ...p, description: e.target.value }))}
                placeholder="Optional description" style={{ width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box' }}/>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 14 }}>
              <div>
                <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Cost category</label>
                <select value={form.category || ''} onChange={e => setForm(p => ({ ...p, category: e.target.value }))}
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box', background: '#fff' }}>
                  <option value="">— None —</option>
                  {[...new Set(['Departments', 'Projects', 'Branches', 'Products', ...centers.map(c => c.category).filter(Boolean)])].map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Department (for cost by department)</label>
                <select value={form.department || ''} onChange={e => setForm(p => ({ ...p, department: e.target.value }))}
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box', background: '#fff' }}>
                  <option value="">— None —</option>
                  {departments.map(d => <option key={d} value={d}>{d}</option>)}
                </select>
              </div>
            </div>
            <div style={{ marginBottom: 20 }}>
              <label style={{ fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 }}>Parent Cost Center</label>
              <select value={form.parent_id} onChange={e => setForm(p => ({ ...p, parent_id: e.target.value }))}
                style={{ width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 13, boxSizing: 'border-box' }}>
                <option value="">— None (top level) —</option>
                {centers.filter(c => c.id !== form.editing).map(c => (
                  <option key={c.id} value={c.id}>{c.code} — {c.name}</option>
                ))}
              </select>
            </div>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => setForm({ open: false })}
                style={{ padding: '8px 16px', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer', fontSize: 13 }}>
                Cancel
              </button>
              <button onClick={save}
                style={{ padding: '8px 16px', background: '#6B3FDB', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
                {form.editing ? 'Save Changes' : 'Create'}
              </button>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}
