import { useState, useEffect } from 'react';
import {
  Plus, Edit2, Trash2, RefreshCw, AlertCircle, X, ChevronDown,
  ChevronUp, Target,
} from 'lucide-react';
import { useAuth } from '@/context/AuthContext';
import api from '@/services/api/client';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import ListFilters, { matchesSearch, optionsFrom } from '../components/ListFilters';

const inp = { background: 'var(--color-background)', border: '1px solid var(--color-border-tertiary)', borderRadius: 8, padding: '8px 12px', fontSize: 13, width: '100%', color: 'var(--color-text-primary)' };

const BLANK_DEF = { name: '', description: '', weightage: 100, department: '', role_level: '' };
const LEVELS = ['Junior', 'Mid-Level', 'Senior', 'Lead', 'Manager', 'Senior Manager', 'Director', 'VP', 'C-Level'];

export default function KRAManagement() {
  const [openRow, setOpenRow] = useState(null);
  // hasAnyRole, not user.role: `role` is only the PRIMARY role of a many-to-many
  // set, so gating on it alone hid these controls from anyone holding manager/hr
  // as a secondary role. See AuthContext.
  const { hasAnyRole } = useAuth();
  const isHR  = hasAnyRole('hr', 'hr_manager', 'super_admin', 'admin');

  const [tab, setTab]           = useState('definitions');
  const [defs, setDefs]         = useState([]);
  const [loading, setLoading]   = useState(true);
  const [error, setError]       = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [editId, setEditId]     = useState(null);
  const [form, setForm]         = useState(BLANK_DEF);
  const [saving, setSaving]     = useState(false);
  const [analytics, setAnalytics] = useState([]);
  const [pendingDeactivate, setPendingDeactivate] = useState(null);
  const [deptList, setDeptList] = useState([]);
  // Filters (2026-11-26): templates by text, department and level; analytics by department.
  const [q, setQ] = useState('');
  const [fDept, setFDept] = useState('');
  const [fLevel, setFLevel] = useState('');
  const [aq, setAq] = useState('');
  // A blank department / level on a template means "all"; '__all' picks those.
  const shownDefs = defs.filter(d => matchesSearch(q, d.name, d.description, d.department, d.role_level)
    && (!fDept || (fDept === '__all' ? !d.department : d.department === fDept))
    && (!fLevel || (fLevel === '__all' ? !d.role_level : d.role_level === fLevel)));
  const shownAnalytics = analytics.filter(a => matchesSearch(aq, a.department));

  async function loadDefs() {
    setLoading(true);
    try {
      const res = await api.get('/performance/kras/definitions');
      setDefs(res.data || []);
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }

  async function loadAnalytics() {
    try {
      const res = await api.get('/performance/kras/analytics/summary');
      setAnalytics(res.data || []);
    } catch { /* non-fatal */ }
  }

  useEffect(() => {
    loadDefs();
    loadAnalytics();
    api.get('/admin/config/departments')
      .then(r => setDeptList(Array.isArray(r.data) ? r.data.map(d => d.name || d) : []))
      .catch(() => setDeptList([]));
  }, []);

  function openNew()   { setForm(BLANK_DEF); setEditId(null); setShowForm(true); }
  function openEdit(d) { setForm({ name: d.name, description: d.description || '', weightage: d.weightage, department: d.department || '', role_level: d.role_level || '' }); setEditId(d.id); setShowForm(true); }

  async function save() {
    if (!form.name.trim()) { setError('Give the template a name'); return; }
    const w = Number(form.weightage);
    if (!(w > 0 && w <= 100)) { setError('Weightage must be from 1 to 100 %'); return; }
    setSaving(true);
    try {
      if (editId) await api.patch(`/performance/kras/definitions/${editId}`, form);
      else        await api.post('/performance/kras/definitions', form);
      setShowForm(false);
      loadDefs();
    } catch (e) { setError(e?.response?.data?.error || e.message); }
    finally { setSaving(false); }
  }

  async function deactivate() {
    if (!pendingDeactivate) return;
    const id = pendingDeactivate;
    setPendingDeactivate(null);
    try { await api.delete(`/performance/kras/definitions/${id}`); loadDefs(); }
    catch (e) { setError(e.message); }
  }

  return (
    <PageShell dock={
      <PageHero
        icon={Target}
        eyebrow="Performance"
        title="KRA Templates"
        subtitle="Standard result areas per role. Managers add them to a team member's goals in Goals & KPIs (New goal → Start from a KRA template); the goal's progress is the KRA score."
        actions={isHR && (
          <button className="plh-cta" onClick={openNew}>
            <Plus size={15} /> New KRA
          </button>
        )}
      />
    }>

      <ConfirmDialog
        open={!!pendingDeactivate}
        title="Deactivate KRA"
        message="Deactivate this KRA definition?"
        confirmLabel="Deactivate"
        variant="warning"
        onConfirm={deactivate}
        onCancel={() => setPendingDeactivate(null)}
      />

      {/* Tabs */}
      <div style={{ display: 'flex', gap: 0, marginBottom: 24, borderBottom: '1px solid var(--color-border-tertiary)' }}>
        {['definitions', 'analytics'].map(t => (
          <button key={t} onClick={() => setTab(t)} style={{
            padding: '8px 20px', border: 'none', background: 'none', cursor: 'pointer',
            fontSize: 13, fontWeight: tab === t ? 600 : 400,
            color: tab === t ? 'var(--color-primary)' : 'var(--color-text-secondary)',
            borderBottom: tab === t ? '2px solid var(--color-primary)' : '2px solid transparent',
            marginBottom: -1, textTransform: 'capitalize',
          }}>{t}</button>
        ))}
      </div>

      {error && (
        <div style={{ background: '#ef444418', color: '#ef4444', padding: '10px 14px', borderRadius: 8, marginBottom: 16, fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
          <AlertCircle size={15} /> {error}
          <button onClick={() => setError(null)} style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', color: '#ef4444' }}><X size={14} /></button>
        </div>
      )}

      {tab === 'definitions' && (
        <>
          {showForm && (
            <div style={{ background: 'var(--color-background-secondary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 12, padding: 20, marginBottom: 20 }}>
              <h3 style={{ fontSize: 14, fontWeight: 600, margin: '0 0 16px' }}>{editId ? 'Edit KRA Definition' : 'New KRA Definition'}</h3>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
                <div><label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Name *</label><input style={inp} value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. Revenue Achievement" /></div>
                <div><label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Weightage (%)</label><input type="number" style={inp} value={form.weightage} onChange={e => setForm(f => ({ ...f, weightage: e.target.value }))} /></div>
                <div><label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Department</label>
                  <select style={inp} value={form.department} onChange={e => setForm(f => ({ ...f, department: e.target.value }))}>
                    <option value="">All Departments</option>
                    {deptList.map(d => <option key={d} value={d}>{d}</option>)}
                  </select>
                </div>
                <div><label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Role Level</label>
                <select style={inp} value={form.role_level} onChange={e => setForm(f => ({ ...f, role_level: e.target.value }))}>
                  <option value="">-- All Levels --</option>
                  {LEVELS.map(l => <option key={l} value={l}>{l}</option>)}
                </select></div>
                <div style={{ gridColumn: '1 / -1' }}><label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Description</label><textarea style={{ ...inp, resize: 'vertical', minHeight: 56 }} value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} placeholder="What does this KRA measure?" /></div>
              </div>
              <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
                <button onClick={save} disabled={saving} style={{ padding: '8px 20px', background: 'var(--color-primary)', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>{saving ? 'Saving...' : editId ? 'Update' : 'Create'}</button>
                <button onClick={() => setShowForm(false)} style={{ padding: '8px 20px', background: 'var(--color-background)', border: '1px solid var(--color-border-tertiary)', borderRadius: 8, cursor: 'pointer', fontSize: 13 }}>Cancel</button>
              </div>
            </div>
          )}

          {!loading && defs.length > 0 && (
            <ListFilters search={q} onSearch={setQ} placeholder="Search template name or description…" noun="template"
              selects={[
                { key: 'dept', label: 'Department', value: fDept, onChange: setFDept,
                  options: [{ value: '__all', label: 'For all departments' }, ...optionsFrom(defs, d => d.department)] },
                { key: 'level', label: 'Level', value: fLevel, onChange: setFLevel, allLabel: 'All levels',
                  options: [{ value: '__all', label: 'For all levels' }, ...optionsFrom(defs, d => d.role_level)] },
              ]}
              shown={shownDefs.length} total={defs.length} onClear={() => { setQ(''); setFDept(''); setFLevel(''); }} />
          )}
          {loading ? (
            <div style={{ textAlign: 'center', padding: 48, color: 'var(--color-text-secondary)' }}><RefreshCw size={18} style={{ animation: 'spin 1s linear infinite' }} /></div>
          ) : defs.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 48, background: 'var(--color-background-secondary)', borderRadius: 12, border: '0.5px solid var(--color-border-tertiary)', color: 'var(--color-text-secondary)' }}>
              <p style={{ margin: 0, fontWeight: 500 }}>No KRA definitions yet</p>
              <p style={{ margin: '4px 0 0', fontSize: 13 }}>Create KRA templates that managers can assign to employees during reviews</p>
            </div>
          ) : shownDefs.length === 0 ? (
            <p style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-secondary)', fontSize: 13 }}>No template matches these filters.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {shownDefs.map(d => (
                <div key={d.id} style={{ background: 'var(--color-background-secondary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 10, padding: '14px 18px', display: 'flex', alignItems: 'flex-start', gap: 16 }}>
                  <div style={{ flex: 1 }}>
                    <p style={{ margin: '0 0 4px', fontWeight: 600, fontSize: 14, color: 'var(--color-text-primary)' }}>{d.name}</p>
                    {d.description && <p style={{ margin: '0 0 4px', fontSize: 13, color: 'var(--color-text-secondary)' }}>{d.description}</p>}
                    <div style={{ display: 'flex', gap: 16, fontSize: 12, color: 'var(--color-text-tertiary)' }}>
                      <span>Weightage: <strong style={{ color: 'var(--color-text-primary)' }}>{d.weightage}%</strong></span>
                      <span>Dept: {d.department || 'All'}</span>
                      <span>Level: {d.role_level || 'All'}</span>
                    </div>
                  </div>
                  {isHR && (
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button onClick={() => openEdit(d)} aria-label={`Edit ${d.name}`} title="Edit" style={{ padding: 6, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)' }}><Edit2 size={14} /></button>
                      <button onClick={() => setPendingDeactivate(d.id)} aria-label={`Deactivate ${d.name}`} title="Deactivate" style={{ padding: 6, background: 'none', border: 'none', cursor: 'pointer', color: '#ef4444' }}><Trash2 size={14} /></button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {tab === 'analytics' && (
        <div>
          {analytics.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 48, background: 'var(--color-background-secondary)', borderRadius: 12, border: '0.5px solid var(--color-border-tertiary)', color: 'var(--color-text-secondary)' }}>
              <p style={{ margin: 0 }}>No goals have been made from KRA templates yet</p>
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <ListFilters search={aq} onSearch={setAq} placeholder="Search department…" noun="department"
                shown={shownAnalytics.length} total={analytics.length} onClear={() => setAq('')} />
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--color-border-tertiary)' }}>
                    {['Department', 'Employees with KRA goals', 'KRA goals', 'Avg progress %', 'Avg weightage'].map(h => (
                      <th key={h} style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600, color: 'var(--color-text-secondary)', fontSize: 12 }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shownAnalytics.map((a, i) => (
                    <tr key={i} {...rowOpen(() => setOpenRow(a), { borderBottom: '0.5px solid var(--color-border-tertiary)' })}>
                      <td style={{ padding: '10px 12px', fontWeight: 500 }}>{a.department || '—'}</td>
                      <td style={{ padding: '10px 12px' }}>{a.employees_with_kras}</td>
                      <td style={{ padding: '10px 12px' }}>{a.total_kras}</td>
                      <td style={{ padding: '10px 12px' }}>
                        {a.avg_kra_score ? (
                          <span style={{ background: '#10b98118', color: '#10b981', padding: '2px 8px', borderRadius: 12, fontWeight: 600, fontSize: 12 }}>{a.avg_kra_score}</span>
                        ) : '—'}
                      </td>
                      <td style={{ padding: '10px 12px' }}>{a.avg_weightage ? `${a.avg_weightage}%` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {openRow && <RecordDialog title={`KRAs · ${openRow.department || 'No department'}`} record={openRow} onClose={() => setOpenRow(null)} />}
    </PageShell>
  );
}
