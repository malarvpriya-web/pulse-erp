import { useState, useEffect, useCallback } from 'react';
import {
  Plus, RefreshCw, AlertCircle, X, BarChart2, Sliders, CheckCircle,
  ShieldCheck,
} from 'lucide-react';
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid,
  ResponsiveContainer, Cell, ReferenceLine
} from 'recharts';
import { useAuth } from '@/context/AuthContext';
import api from '@/services/api/client';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { PageHero, PageShell, rowOpen } from '@/components/pulse-ui';
import ListFilters, { matchesSearch, optionsFrom, fmtDate, apiError, humanize } from '../components/ListFilters';

const COLORS = ['#ef4444', '#7c5cf0', '#10b981', '#3b82f6', '#8b5cf6'];
const inp = { background: 'var(--color-background)', border: '1px solid var(--color-border-tertiary)', borderRadius: 8, padding: '8px 12px', fontSize: 13, width: '100%', color: 'var(--color-text-primary)', boxSizing: 'border-box' };
const lbl = { fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 };
const BLANK = { session_name: '', session_date: '', department: '', cycle_id: '', notes: '' };
const STAGE = { manager_submitted: 'Manager reviewed', self_submitted: 'With the manager', completed: 'Approved' };

/**
 * Calibration (2026-11-26 audit).
 *
 * Bell Curve — approved ratings by cycle and department.
 * Sessions — HR opens a session for a cycle (and optionally a department),
 * then, for each review the manager has submitted, sets the calibrated rating
 * with a reason. That rating is what the super admin sees pre-filled in Final
 * Approval (it used to be wiped there, because the box started from the
 * manager's rating). Finalize locks the session.
 */
export default function CalibrationCenter() {
  const { hasAnyRole } = useAuth();
  const isHR = hasAnyRole('hr', 'hr_manager', 'super_admin', 'admin');

  const [tab, setTab]           = useState('bell-curve');
  const [sessions, setSessions] = useState([]);
  const [cycles, setCycles]     = useState([]);
  const [bellData, setBellData] = useState({ distribution: [], total: 0, weighted_avg: 0 });
  const [loading, setLoading]   = useState(true);
  const [error, setError]       = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving]     = useState(false);
  const [dept, setDept]         = useState('');
  const [bellCycle, setBellCycle] = useState('');
  const [form, setForm]         = useState(BLANK);
  const [editId, setEditId]     = useState(null);   // session being edited, null = new
  const [deptList, setDeptList] = useState([]);
  const [pendingFinalize, setPendingFinalize] = useState(null);
  const [openSession, setOpenSession] = useState(null);
  // Session filters
  const [q, setQ] = useState('');
  const [fStatus, setFStatus] = useState('');
  const [fDept, setFDept] = useState('');

  const loadBell = useCallback(async () => {
    try {
      const params = {};
      if (dept) params.department = dept;
      if (bellCycle) params.cycle_id = bellCycle;
      const res = await api.get('/performance/calibration/bell-curve', { params });
      setBellData(res.data || { distribution: [], total: 0, weighted_avg: 0 });
    } catch (e) { setError(apiError(e, 'The bell curve could not be loaded')); }
  }, [dept, bellCycle]);

  async function loadSessions() {
    try {
      const res = await api.get('/performance/calibration/sessions');
      setSessions(res.data || []);
    } catch (e) { setError(apiError(e, 'Sessions could not be loaded')); }
  }

  useEffect(() => {
    // Ratings across the company are HR's (2026-11-26): a manager who can open
    // this tab gets an explanation, not an "HR access required" error.
    if (!isHR) { setLoading(false); return; }
    (async () => { setLoading(true); await Promise.allSettled([loadBell(), loadSessions()]); setLoading(false); })();
    api.get('/admin/config/departments')
      .then(r => setDeptList(Array.isArray(r.data) ? r.data.map(d => d.name || d) : []))
      .catch(() => setDeptList([]));
    api.get('/performance/cycles').then(r => setCycles(Array.isArray(r.data) ? r.data : [])).catch(() => setCycles([]));
  }, []);
  useEffect(() => { if (isHR && tab === 'bell-curve') loadBell(); }, [loadBell, tab, isHR]);

  const openEditSession = (s) => {
    setEditId(s.id);
    setForm({ session_name: s.session_name || '', session_date: s.session_date?.slice(0, 10) || '', department: s.department || '',
      cycle_id: s.cycle_id ? String(s.cycle_id) : '', notes: s.notes || '' });
    setShowForm(true);
  };
  async function createSession() {
    if (!form.session_name.trim()) { setError('Give the session a name'); return; }
    setSaving(true);
    try {
      const body = { ...form, session_name: form.session_name.trim(), cycle_id: form.cycle_id ? Number(form.cycle_id) : null };
      if (editId) await api.patch(`/performance/calibration/sessions/${editId}`, body);
      else await api.post('/performance/calibration/sessions', body);
      setShowForm(false);
      setEditId(null);
      setForm(BLANK);
      loadSessions();
    } catch (e) { setError(apiError(e, 'Could not create the session')); }
    finally { setSaving(false); }
  }

  async function finalizeSession() {
    const id = pendingFinalize;
    setPendingFinalize(null);
    try { await api.post(`/performance/calibration/sessions/${id}/finalize`); loadSessions(); }
    catch (e) { setError(apiError(e, 'Could not finalize')); }
  }

  const dist   = bellData.distribution || [];
  const avgVal = Number(bellData.weighted_avg) || 0;
  const cycleName = (id) => cycles.find(c => String(c.id) === String(id))?.name;
  const shownSessions = sessions.filter(s => matchesSearch(q, s.session_name, s.department, s.notes, cycleName(s.cycle_id))
    && (!fStatus || s.status === fStatus) && (!fDept || (fDept === '__all' ? !s.department : s.department === fDept)));

  return (
    <PageShell dock={
      <PageHero
        icon={ShieldCheck}
        eyebrow="Performance"
        title="Calibration Center"
        actions={isHR && tab === 'sessions' && (
          <button className="plh-cta" onClick={() => { setEditId(null); setForm(BLANK); setShowForm(true); }}>
            <Plus size={15} /> New Session
          </button>
        )}
      />
    }>
      <ConfirmDialog
        open={!!pendingFinalize}
        title="Finalize calibration session"
        message="Finalize this session? Its ratings can no longer be adjusted here; the super admin still approves each review in Final Approval."
        confirmLabel="Finalize"
        variant="warning"
        onConfirm={finalizeSession}
        onCancel={() => setPendingFinalize(null)}
      />

      <div style={{ display: 'flex', gap: 0, marginBottom: 24, borderBottom: '1px solid var(--color-border-tertiary)' }}>
        {[{ key: 'bell-curve', label: 'Bell Curve' }, { key: 'sessions', label: `Sessions (${sessions.length})` }].map(t => (
          <button key={t.key} onClick={() => setTab(t.key)} style={{
            padding: '8px 20px', border: 'none', background: 'none', cursor: 'pointer', fontSize: 13,
            fontWeight: tab === t.key ? 600 : 400,
            color: tab === t.key ? 'var(--color-primary)' : 'var(--color-text-secondary)',
            borderBottom: tab === t.key ? '2px solid var(--color-primary)' : '2px solid transparent',
            marginBottom: -1,
          }}>{t.label}</button>
        ))}
      </div>

      {error && (
        <div role="alert" style={{ background: '#ef444418', color: '#ef4444', padding: '10px 14px', borderRadius: 8, marginBottom: 16, fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
          <AlertCircle size={15} /> {error}
          <button onClick={() => setError(null)} aria-label="Dismiss" style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', color: '#ef4444' }}><X size={14} /></button>
        </div>
      )}

      {!isHR ? (
        <div style={{ textAlign: 'center', padding: 48, background: 'var(--color-background-secondary)', borderRadius: 12, border: '0.5px solid var(--color-border-tertiary)', color: 'var(--color-text-secondary)' }}>
          <ShieldCheck size={36} style={{ marginBottom: 12, opacity: 0.4 }} />
          <p style={{ margin: 0, fontWeight: 500 }}>Calibration is done by HR</p>
          <p style={{ margin: '4px 0 0', fontSize: 13 }}>It compares ratings across the whole company. Your team&apos;s ratings are in Cycles &amp; Goals → Team Performance.</p>
        </div>
      ) : loading ? (
        <div style={{ textAlign: 'center', padding: 48 }}><RefreshCw size={18} style={{ animation: 'spin 1s linear infinite', color: 'var(--color-primary)' }} /></div>
      ) : tab === 'bell-curve' ? (
        <div>
          <ListFilters
            selects={[
              { key: 'cycle', label: 'Review cycle', value: bellCycle, onChange: setBellCycle, allLabel: 'All cycles', width: 200,
                options: cycles.map(c => ({ value: String(c.id), label: c.name })) },
              { key: 'dept', label: 'Department', value: dept, onChange: setDept, allLabel: 'All departments',
                options: deptList.map(d => ({ value: d, label: d })) },
            ]}
            onClear={() => { setDept(''); setBellCycle(''); }} />

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 16, marginBottom: 24 }}>
            {[
              { label: 'Employees with an approved rating', value: bellData.total },
              { label: 'Weighted Avg Rating', value: avgVal.toFixed(2) },
              { label: 'Rating Bands', value: dist.length },
            ].map(k => (
              <div key={k.label} style={{ background: 'var(--color-background-secondary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 10, padding: '16px 20px' }}>
                <p style={{ fontSize: 22, fontWeight: 700, margin: 0, color: 'var(--color-text-primary)' }}>{k.value}</p>
                <p style={{ fontSize: 12, color: 'var(--color-text-secondary)', margin: 0 }}>{k.label}</p>
              </div>
            ))}
          </div>

          {dist.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 48, background: 'var(--color-background-secondary)', borderRadius: 12, border: '0.5px solid var(--color-border-tertiary)', color: 'var(--color-text-secondary)' }}>
              <BarChart2 size={36} style={{ marginBottom: 12, opacity: 0.4 }} />
              <p style={{ margin: 0 }}>No approved reviews with ratings for these filters</p>
            </div>
          ) : (
            <div style={{ background: 'var(--color-background-secondary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 12, padding: 20 }}>
              <h3 style={{ fontSize: 14, fontWeight: 600, margin: '0 0 16px', display: 'flex', alignItems: 'center', gap: 6 }}>
                <BarChart2 size={15} /> Rating Distribution (Bell Curve)
                <span style={{ marginLeft: 'auto', fontSize: 12, fontWeight: 400, color: 'var(--color-text-secondary)' }}>
                  Avg: <strong>{avgVal.toFixed(2)}</strong>
                </span>
              </h3>
              <ResponsiveContainer width="100%" height={300}>
                <BarChart data={dist} margin={{ top: 10 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-tertiary)" />
                  <XAxis dataKey="rating_band" tick={{ fontSize: 12 }} label={{ value: 'Rating', position: 'insideBottom', offset: -4, fontSize: 12 }} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 12 }} label={{ value: 'Employees', angle: -90, position: 'insideLeft', fontSize: 12 }} />
                  <Tooltip formatter={(v) => [v, 'Employees']} labelFormatter={l => `Rating: ${l}`} />
                  <ReferenceLine x={avgVal.toFixed(1)} stroke="#8b5cf6" strokeDasharray="4 4" label={{ value: 'Avg', fill: '#8b5cf6', fontSize: 11 }} />
                  <Bar dataKey="count" radius={[4, 4, 0, 0]}>
                    {dist.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
              <div style={{ display: 'flex', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
                {dist.map((d, i) => (
                  <div key={i} title={(d.employees || []).join(', ')} style={{ background: `${COLORS[i % COLORS.length]}18`, padding: '6px 12px', borderRadius: 8, fontSize: 12 }}>
                    <strong style={{ color: COLORS[i % COLORS.length] }}>Rating {d.rating_band}</strong>: {d.count} ({d.percentage}%)
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div>
          {showForm && (
            <div style={{ background: 'var(--color-background-secondary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 12, padding: 20, marginBottom: 20 }}>
              <h3 style={{ fontSize: 14, fontWeight: 600, margin: '0 0 16px' }}>{editId ? 'Edit Calibration Session' : 'New Calibration Session'}</h3>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
                <div><label style={lbl} htmlFor="cs-name">Session Name *</label><input id="cs-name" style={inp} value={form.session_name} onChange={e => setForm(f => ({ ...f, session_name: e.target.value }))} placeholder="e.g. FY 2026-27 Calibration — Production" /></div>
                <div><label style={lbl} htmlFor="cs-cycle">Review cycle</label>
                  <select id="cs-cycle" style={inp} value={form.cycle_id} onChange={e => setForm(f => ({ ...f, cycle_id: e.target.value }))}>
                    <option value="">Any cycle</option>
                    {cycles.map(c => <option key={c.id} value={c.id}>{c.name} ({humanize(c.status)})</option>)}
                  </select></div>
                <div><label style={lbl} htmlFor="cs-date">Session Date</label><input id="cs-date" type="date" style={inp} value={form.session_date} onChange={e => setForm(f => ({ ...f, session_date: e.target.value }))} /></div>
                <div><label style={lbl} htmlFor="cs-dept">Department</label>
                  <select id="cs-dept" style={inp} value={form.department} onChange={e => setForm(f => ({ ...f, department: e.target.value }))}>
                    <option value="">All Departments</option>
                    {deptList.map(d => <option key={d} value={d}>{d}</option>)}
                  </select>
                </div>
                <div style={{ gridColumn: '1 / -1' }}><label style={lbl} htmlFor="cs-notes">Notes</label><input id="cs-notes" style={inp} value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} /></div>
              </div>
              <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
                <button className="pulse-btn-primary" onClick={createSession} disabled={saving}>{saving ? 'Saving...' : editId ? 'Save changes' : 'Create Session'}</button>
                <button className="pulse-btn-secondary" onClick={() => { setShowForm(false); setEditId(null); }}>Cancel</button>
              </div>
            </div>
          )}

          {sessions.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 48, background: 'var(--color-background-secondary)', borderRadius: 12, border: '0.5px solid var(--color-border-tertiary)', color: 'var(--color-text-secondary)' }}>
              <Sliders size={36} style={{ marginBottom: 12, opacity: 0.4 }} />
              <p style={{ margin: 0 }}>No calibration sessions yet</p>
              {isHR && <p style={{ margin: '4px 0 0', fontSize: 13 }}>Create a session to begin calibrating ratings</p>}
            </div>
          ) : (
            <>
              <ListFilters search={q} onSearch={setQ} placeholder="Search session, cycle or notes…" noun="session"
                selects={[
                  { key: 'status', label: 'Status', value: fStatus, onChange: setFStatus, allLabel: 'All statuses', options: optionsFrom(sessions, s => s.status, humanize) },
                  { key: 'dept', label: 'Department', value: fDept, onChange: setFDept, allLabel: 'All departments',
                    options: [{ value: '__all', label: 'Whole company' }, ...optionsFrom(sessions, s => s.department)] },
                ]}
                shown={shownSessions.length} total={sessions.length} onClear={() => { setQ(''); setFStatus(''); setFDept(''); }} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {shownSessions.length === 0 && <p style={{ textAlign: 'center', padding: 24, color: 'var(--color-text-secondary)', fontSize: 13 }}>No session matches these filters.</p>}
                {shownSessions.map(s => {
                  const statusColor = s.status === 'completed' ? '#10b981' : s.status === 'in_progress' ? '#3b82f6' : '#7c5cf0';
                  return (
                    <div key={s.id} {...(isHR ? rowOpen(() => setOpenSession(s)) : {})} style={{ ...(isHR ? { cursor: 'pointer' } : {}), background: 'var(--color-background-secondary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 12, padding: '16px 20px', display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
                      <div style={{ flex: '1 1 280px' }}>
                        <p style={{ margin: '0 0 4px', fontWeight: 600, fontSize: 14 }}>{s.session_name}</p>
                        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                          {s.session_date && <span>Date: {fmtDate(s.session_date)}</span>}
                          <span>Cycle: {cycleName(s.cycle_id) || 'Any'}</span>
                          <span>Dept: {s.department || 'Whole company'}</span>
                          <span>Adjustments: {s.adjustment_count}</span>
                          {s.facilitator_name && <span>Facilitator: {s.facilitator_name}</span>}
                        </div>
                      </div>
                      <span style={{ background: `${statusColor}18`, color: statusColor, padding: '2px 10px', borderRadius: 20, fontSize: 11, fontWeight: 600, textTransform: 'uppercase' }}>{humanize(s.status)}</span>
                      {isHR && (
                        <button onClick={() => setOpenSession(s)} className="pulse-btn-secondary" style={{ fontSize: 12, padding: '6px 14px' }}>
                          {s.status === 'completed' ? 'View' : 'Open & calibrate'}
                        </button>
                      )}
                      {isHR && s.status !== 'completed' && (
                        <button onClick={() => openEditSession(s)} className="pulse-btn-secondary" style={{ fontSize: 12, padding: '6px 14px' }}>Edit</button>
                      )}
                      {isHR && s.status !== 'completed' && (
                        <button onClick={() => setPendingFinalize(s.id)} style={{ padding: '6px 14px', background: '#10b98118', color: '#10b981', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
                          <CheckCircle size={12} /> Finalize
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {openSession && <SessionDialog session={openSession} cycleName={cycleName(openSession.cycle_id)}
        onClose={() => { setOpenSession(null); loadSessions(); }} />}
    </PageShell>
  );
}

/**
 * One session: every review in its cycle / department that the manager has
 * submitted (or the super admin already approved), with the rating each step
 * gave and the calibrated rating set here.
 */
function SessionDialog({ session, cycleName, onClose }) {
  const [rows, setRows] = useState(null);
  const [adj, setAdj] = useState({});        // review_id → adjustment row
  const [edit, setEdit] = useState({});      // review_id → { rating, why }
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [fStage, setFStage] = useState('');
  const locked = session.status === 'completed';

  const load = useCallback(async () => {
    setErr('');
    try {
      const [queue, detail] = await Promise.all([
        api.get('/performance/approval-queue', { params: session.cycle_id ? { cycle_id: session.cycle_id } : {} }),
        api.get(`/performance/calibration/sessions/${session.id}`),
      ]);
      const list = (queue.data?.rows || []).filter(r => ['manager_submitted', 'completed'].includes(r.status)
        && (!session.department || r.department === session.department));
      const byReview = {};
      for (const a of detail.data?.adjustments || []) byReview[a.review_id] = a;
      setRows(list); setAdj(byReview);
    } catch (e) { setErr(apiError(e, 'The reviews could not be loaded')); setRows([]); }
  }, [session]);
  useEffect(() => { load(); }, [load]);

  const save = async (r) => {
    const e = edit[r.id] || {};
    const v = Number(e.rating);
    if (!(v >= 1 && v <= 5)) { setErr('The calibrated rating must be from 1 to 5'); return; }
    if (!String(e.why || '').trim()) { setErr('Say why the rating is calibrated'); return; }
    setBusy(r.id); setErr('');
    try {
      await api.post(`/performance/calibration/sessions/${session.id}/adjust`, {
        review_id: r.id, employee_id: r.employee_id,
        original_rating: r.final_rating, proposed_rating: v, final_rating: v, justification: e.why.trim(),
      });
      setEdit(x => { const n = { ...x }; delete n[r.id]; return n; });
      await load();
    } catch (ex) { setErr(apiError(ex, 'Could not save the calibration')); }
    finally { setBusy(null); }
  };

  const shown = (rows || []).filter(r => matchesSearch(q, r.employee_name, r.office_id, r.designation, r.department, r.manager_name)
    && (!fStage || r.status === fStage));

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={onClose}>
      <div role="dialog" aria-label={`Calibration session ${session.session_name}`} onClick={e => e.stopPropagation()}
        style={{ background: 'var(--color-background, #fff)', borderRadius: 12, width: 980, maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100vh - 48px)', display: 'flex', flexDirection: 'column', boxShadow: '0 8px 32px rgba(0,0,0,0.2)' }}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--color-border-tertiary)', display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <div style={{ flex: 1 }}>
            <h3 style={{ margin: 0, fontSize: 16 }}>{session.session_name}</h3>
            <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--color-text-secondary)' }}>
              {cycleName || 'Any cycle'} · {session.department || 'Whole company'} · {locked ? 'Finalized — read only' : 'Set a calibrated rating with a reason; the super admin sees it in Final Approval'}
            </p>
          </div>
          <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer' }}><X size={18} /></button>
        </div>
        <div style={{ padding: 16, overflowY: 'auto' }}>
          {err && <div role="alert" style={{ background: '#fef2f2', color: '#991b1b', padding: '8px 12px', borderRadius: 8, fontSize: 13, marginBottom: 12 }}>{err}</div>}
          {rows === null ? <p style={{ textAlign: 'center', padding: 24, color: '#9ca3af' }}>Loading…</p> : rows.length === 0 ? (
            <p style={{ textAlign: 'center', padding: 24, color: 'var(--color-text-secondary)', fontSize: 13 }}>
              No review here has been through the manager yet. Reviews appear once the manager submits them.
            </p>
          ) : (
            <>
              <ListFilters search={q} onSearch={setQ} placeholder="Search employee, manager…" noun="review"
                selects={[{ key: 'stage', label: 'Stage', value: fStage, onChange: setFStage, allLabel: 'All stages',
                  options: optionsFrom(rows, r => r.status, s => STAGE[s] || humanize(s)) }]}
                shown={shown.length} total={rows.length} onClear={() => { setQ(''); setFStage(''); }} />
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ textAlign: 'left', background: '#faf9ff' }}>
                      {['Employee', 'Manager', 'Marks / 100', 'Manager’s rating', 'Calibrated', 'Calibrate to', 'Reason', ''].map(h => (
                        <th key={h} style={{ padding: '8px 10px', fontWeight: 600, color: '#6b7280', whiteSpace: 'nowrap' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map(r => {
                      const a = adj[r.id];
                      const e = edit[r.id];
                      const canEdit = !locked && r.status !== 'completed';
                      return (
                        <tr key={r.id} style={{ borderTop: '1px solid #f3f4f6' }}>
                          <td style={{ padding: '8px 10px' }}><div style={{ fontWeight: 600 }}>{r.employee_name}</div>
                            <div style={{ fontSize: 11, color: '#6b7280' }}>{[r.office_id, r.designation, r.department].filter(Boolean).join(' · ')}</div></td>
                          <td style={{ padding: '8px 10px' }}>{r.manager_name || '—'}</td>
                          <td style={{ padding: '8px 10px' }}>{r.total_marks != null ? Number(r.total_marks) : '—'}</td>
                          <td style={{ padding: '8px 10px' }}>{r.final_rating != null ? Number(r.final_rating) : '—'}</td>
                          <td style={{ padding: '8px 10px', fontWeight: 600 }}>{r.calibrated_rating != null ? Number(r.calibrated_rating) : '—'}
                            {a?.justification && <div style={{ fontSize: 11, color: '#6b7280', fontWeight: 400, maxWidth: 200 }}>{a.justification}{a.adjusted_by_name ? ` — ${a.adjusted_by_name}` : ''}</div>}</td>
                          <td style={{ padding: '8px 10px' }}>
                            {canEdit ? <input type="number" min="1" max="5" step="0.1" aria-label={`Calibrated rating for ${r.employee_name}`} style={{ ...inp, width: 80 }}
                              value={e?.rating ?? ''} placeholder={String(Number(r.calibrated_rating ?? r.final_rating ?? '')) || ''}
                              onChange={ev => setEdit(x => ({ ...x, [r.id]: { ...(x[r.id] || {}), rating: ev.target.value } }))} /> : <span style={{ color: '#9ca3af' }}>{r.status === 'completed' ? 'Approved' : '—'}</span>}
                          </td>
                          <td style={{ padding: '8px 10px' }}>
                            {canEdit && <input aria-label={`Reason for ${r.employee_name}`} style={{ ...inp, minWidth: 180 }} placeholder="Why"
                              value={e?.why ?? ''} onChange={ev => setEdit(x => ({ ...x, [r.id]: { ...(x[r.id] || {}), why: ev.target.value } }))} />}
                          </td>
                          <td style={{ padding: '8px 10px' }}>
                            {canEdit && <button className="pulse-btn-primary" style={{ fontSize: 12, padding: '6px 12px' }} disabled={busy === r.id || !e?.rating} onClick={() => save(r)}>
                              {busy === r.id ? 'Saving…' : 'Save'}</button>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
