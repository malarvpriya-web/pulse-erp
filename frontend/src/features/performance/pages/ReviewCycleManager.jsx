import { useState, useEffect } from 'react';
import {
  Plus, Play, X, Edit2, RefreshCw, ChevronDown, ChevronUp, CheckCircle,
  Clock, AlertCircle, Target, Send, Trash2,
} from 'lucide-react';
import { useAuth } from '@/context/AuthContext';
import api from '@/services/api/client';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { PageHero, PageShell } from '@/components/pulse-ui';
import ListFilters, { matchesSearch, optionsFrom, fmtDate, apiError, humanize } from '../components/ListFilters';

const STATUS_COLOR = {
  draft: { bg: '#7c5cf018', text: '#7c5cf0' },
  active: { bg: '#10b98118', text: '#10b981' },
  calibration: { bg: '#3b82f618', text: '#3b82f6' },
  closed: { bg: '#6b728018', text: '#6b7280' },
  completed: { bg: '#6b728018', text: '#6b7280' },
};

function Badge({ status }) {
  const c = STATUS_COLOR[status] || STATUS_COLOR.draft;
  return (
    <span style={{ background: c.bg, color: c.text, padding: '2px 10px', borderRadius: 20, fontSize: 11, fontWeight: 600, textTransform: 'uppercase' }}>
      {humanize(status)}
    </span>
  );
}

const BLANK = {
  name: '', cycle_type: 'annual', review_period: '', financial_year: '',
  start_date: '', end_date: '',
  self_review_deadline: '', manager_review_deadline: '', calibration_deadline: '',
  description: '',
};
// "L2 review" / "HR review" switches were removed (2026-11-26): they were saved
// but the appraisal never read them — it is always employee → manager → super
// admin. The columns stay on review_cycles, untouched.
const TYPES = ['annual', 'half_yearly', 'quarterly', 'project', 'probation'];

export default function ReviewCycleManager() {
  // hasAnyRole, not user.role: `role` is only the PRIMARY role of a many-to-many
  // set, so gating on it alone hid these controls from anyone holding hr as a
  // secondary role. See AuthContext.
  const { hasAnyRole } = useAuth();
  const isHR = hasAnyRole('hr', 'hr_manager', 'super_admin', 'admin');

  const [cycles, setCycles]   = useState([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing]   = useState(null);
  const [form, setForm]         = useState(BLANK);
  const [saving, setSaving]     = useState(false);
  const [error, setError]       = useState(null);
  const [expanded, setExpanded] = useState({});
  const [pendingClose, setPendingClose] = useState(null);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [pendingSend, setPendingSend] = useState(null);   // { cycle, again }
  const [notice, setNotice] = useState(null);
  const [q, setQ] = useState('');
  const [fStatus, setFStatus] = useState('');
  const [fType, setFType] = useState('');
  const [fFy, setFFy] = useState('');
  const shown = cycles.filter(c => matchesSearch(q, c.name, c.review_period, c.financial_year, c.description)
    && (!fStatus || c.status === fStatus) && (!fType || c.cycle_type === fType) && (!fFy || c.financial_year === fFy));

  async function load() {
    setLoading(true);
    try {
      const res = await api.get('/performance/cycles');
      setCycles(res.data || []);
    } catch (e) { setError(apiError(e)); }
    finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  function openNew() { setForm(BLANK); setEditing(null); setShowForm(true); }
  function openEdit(c) {
    setForm({
      name: c.name || '', cycle_type: c.cycle_type || 'annual',
      review_period: c.review_period || '', financial_year: c.financial_year || '',
      start_date: c.start_date?.slice(0, 10) || '', end_date: c.end_date?.slice(0, 10) || '',
      self_review_deadline: c.self_review_deadline?.slice(0, 10) || '',
      manager_review_deadline: c.manager_review_deadline?.slice(0, 10) || '',
      calibration_deadline: c.calibration_deadline?.slice(0, 10) || '',
      description: c.description || '',
    });
    setEditing(c.id);
    setShowForm(true);
  }

  async function save() {
    if (!form.name || !form.review_period) { setError('Cycle name and review period are required'); return; }
    if (!form.start_date || !form.end_date) { setError('Start and end dates are required: attendance, leave, goal and task marks are counted over them'); return; }
    if (form.end_date < form.start_date) { setError('The end date is before the start date'); return; }
    if (form.self_review_deadline && form.manager_review_deadline && form.manager_review_deadline < form.self_review_deadline) {
      setError('The manager review deadline is before the self review deadline'); return;
    }
    if (form.manager_review_deadline && form.calibration_deadline && form.calibration_deadline < form.manager_review_deadline) {
      setError('The final approval deadline is before the manager review deadline'); return;
    }
    setSaving(true);
    try {
      if (editing) {
        await api.patch(`/performance/cycles/${editing}`, form);
      } else {
        await api.post('/performance/cycles', form);
      }
      setShowForm(false);
      load();
    } catch (e) { setError(apiError(e)); }
    finally { setSaving(false); }
  }

  // Activate = send the year's appraisal to every employee and their manager
  // (reviews are created and everyone is notified). "Send again" adds anyone
  // who joined since and reminds whoever has not finished.
  async function send() {
    if (!pendingSend) return;
    const { cycle, again } = pendingSend;
    setPendingSend(null);
    try {
      const r = await api.post(`/performance/cycles/${cycle.id}/${again ? 'launch' : 'activate'}`);
      const out = again ? r.data : r.data?.launch;
      setNotice(`${cycle.name}: ${out?.created ?? 0} new review${out?.created === 1 ? '' : 's'} created · ${out?.notified_employees ?? 0} employee${out?.notified_employees === 1 ? '' : 's'} and ${out?.notified_managers ?? 0} manager${out?.notified_managers === 1 ? '' : 's'} notified${out?.notifications === false ? ' (notifications are switched off in Performance Settings)' : ''}.`);
      load();
    } catch (e) { setError(e?.response?.data?.error || e.message); }
  }

  async function remove() {
    const id = pendingDelete;
    setPendingDelete(null);
    try { await api.delete(`/performance/cycles/${id}`); setNotice('Cycle deleted'); load(); }
    catch (e) { setError(apiError(e, 'Could not delete the cycle')); }
  }

  async function close() {
    if (!pendingClose) return;
    const id = pendingClose;
    setPendingClose(null);
    try { await api.post(`/performance/cycles/${id}/close`); load(); }
    catch (e) { setError(apiError(e)); }
  }

  const inp = { background: 'var(--color-background)', border: '1px solid var(--color-border-tertiary)', borderRadius: 8, padding: '8px 12px', fontSize: 13, width: '100%', color: 'var(--color-text-primary)' };

  return (
    <PageShell dock={
      <PageHero
        icon={Target}
        eyebrow="Performance"
        title="Review Cycle Manager"
        actions={isHR && (
          <button className="plh-cta" onClick={openNew}>
            <Plus size={15} /> New Cycle
          </button>
        )}
      />
    }>

      <ConfirmDialog
        open={!!pendingSend}
        title={pendingSend?.again ? 'Send the appraisal again' : 'Activate and send the appraisal'}
        message={pendingSend?.again
          ? 'Creates a review for anyone who joined since, and reminds every employee and manager whose step is still open.'
          : "Creates a review for every working employee, asks each one for their self-review of the year's achievements, and tells every manager whose appraisals are theirs. Reviews then go to the super admin for final approval."}
        confirmLabel={pendingSend?.again ? 'Send again' : 'Activate & send'}
        onConfirm={send}
        onCancel={() => setPendingSend(null)}
      />

      {notice && (
        <div style={{ background: '#10b98118', color: '#047857', padding: '10px 14px', borderRadius: 8, marginBottom: 16, fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
          <CheckCircle size={15} /> {notice}
          <button onClick={() => setNotice(null)} style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', color: '#047857' }}><X size={14} /></button>
        </div>
      )}

      <ConfirmDialog
        open={!!pendingDelete}
        title="Delete Review Cycle"
        message="Delete this draft cycle? It has not been sent to anyone. This cannot be undone."
        confirmLabel="Delete"
        variant="warning"
        onConfirm={remove}
        onCancel={() => setPendingDelete(null)}
      />

      <ConfirmDialog
        open={!!pendingClose}
        title="Close Review Cycle"
        message="Close this review cycle? This cannot be undone."
        confirmLabel="Close"
        variant="warning"
        onConfirm={close}
        onCancel={() => setPendingClose(null)}
      />

      {error && (
        <div style={{ background: '#ef444418', color: '#ef4444', padding: '10px 14px', borderRadius: 8, marginBottom: 16, fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
          <AlertCircle size={15} /> {error}
          <button onClick={() => setError(null)} style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', color: '#ef4444' }}><X size={14} /></button>
        </div>
      )}

      {/* Create/Edit Form */}
      {showForm && (
        <div style={{
          background: 'var(--color-background-secondary)', border: '0.5px solid var(--color-border-tertiary)',
          borderRadius: 'var(--border-radius-lg)', padding: 24, marginBottom: 24,
        }}>
          <h3 style={{ fontSize: 15, fontWeight: 600, margin: '0 0 20px', color: 'var(--color-text-primary)' }}>
            {editing ? 'Edit Cycle' : 'New Review Cycle'}
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Cycle Name *</label>
              <input style={inp} value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. Annual Review FY 2026-27" />
            </div>
            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Type</label>
              <select style={inp} value={form.cycle_type} onChange={e => setForm(f => ({ ...f, cycle_type: e.target.value }))}>
                {TYPES.map(t => (
                  <option key={t} value={t}>{humanize(t)}</option>
                ))}
              </select>
            </div>
            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Review Period *</label>
              <input style={inp} value={form.review_period} onChange={e => setForm(f => ({ ...f, review_period: e.target.value }))} placeholder="e.g. FY 2026-27" />
            </div>
            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Financial Year</label>
              <input style={inp} value={form.financial_year} onChange={e => setForm(f => ({ ...f, financial_year: e.target.value }))} placeholder="e.g. 2026-27" />
            </div>
            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Start Date *</label>
              <input type="date" style={inp} value={form.start_date} onChange={e => setForm(f => ({ ...f, start_date: e.target.value }))} />
            </div>
            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>End Date *</label>
              <input type="date" style={inp} value={form.end_date} onChange={e => setForm(f => ({ ...f, end_date: e.target.value }))} />
            </div>
            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Self Review Deadline</label>
              <input type="date" style={inp} value={form.self_review_deadline} onChange={e => setForm(f => ({ ...f, self_review_deadline: e.target.value }))} />
            </div>
            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Manager Review Deadline</label>
              <input type="date" style={inp} value={form.manager_review_deadline} onChange={e => setForm(f => ({ ...f, manager_review_deadline: e.target.value }))} />
            </div>
            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Final Approval Deadline (super admin)</label>
              <input type="date" style={inp} value={form.calibration_deadline} onChange={e => setForm(f => ({ ...f, calibration_deadline: e.target.value }))} />
            </div>
            <div style={{ gridColumn: '1 / -1' }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 }}>Description</label>
              <textarea style={{ ...inp, resize: 'vertical', minHeight: 60 }} value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} placeholder="Optional description" />
            </div>
          </div>
          <div style={{ display: 'flex', gap: 10, marginTop: 20 }}>
            <button onClick={save} disabled={saving} style={{
              padding: '8px 20px', background: 'var(--color-primary)', color: '#fff',
              border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600,
            }}>{saving ? 'Saving...' : editing ? 'Update' : 'Create'}</button>
            <button onClick={() => setShowForm(false)} style={{
              padding: '8px 20px', background: 'var(--color-background)',
              border: '1px solid var(--color-border-tertiary)', borderRadius: 8,
              cursor: 'pointer', fontSize: 13, color: 'var(--color-text-secondary)',
            }}>Cancel</button>
          </div>
        </div>
      )}

      {/* Cycles List */}
      {loading ? (
        <div style={{ textAlign: 'center', padding: 48, color: 'var(--color-text-secondary)' }}>
          <RefreshCw size={18} style={{ animation: 'spin 1s linear infinite' }} /> Loading...
        </div>
      ) : cycles.length === 0 ? (
        <div style={{ textAlign: 'center', padding: 48, color: 'var(--color-text-secondary)', background: 'var(--color-background-secondary)', borderRadius: 12, border: '0.5px solid var(--color-border-tertiary)' }}>
          <Clock size={36} style={{ marginBottom: 12, color: 'var(--color-text-tertiary)' }} />
          <p style={{ margin: 0, fontWeight: 500 }}>No review cycles yet</p>
          <p style={{ margin: '4px 0 0', fontSize: 13 }}>Create a cycle to start managing performance reviews</p>
        </div>
      ) : (
        <>
        <ListFilters search={q} onSearch={setQ} placeholder="Search cycle name or period…" noun="cycle"
          selects={[
            { key: 'status', label: 'Status', value: fStatus, onChange: setFStatus, allLabel: 'All statuses', options: optionsFrom(cycles, c => c.status, humanize) },
            { key: 'type', label: 'Type', value: fType, onChange: setFType, allLabel: 'All types', options: optionsFrom(cycles, c => c.cycle_type, humanize) },
            { key: 'fy', label: 'Financial year', value: fFy, onChange: setFFy, allLabel: 'All years', options: optionsFrom(cycles, c => c.financial_year) },
          ]}
          shown={shown.length} total={cycles.length} onClear={() => { setQ(''); setFStatus(''); setFType(''); setFFy(''); }} />
        {shown.length === 0 && <p style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-secondary)', fontSize: 13 }}>No cycle matches these filters.</p>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {shown.map(c => (
            <div key={c.id} style={{
              background: 'var(--color-background-secondary)',
              border: '0.5px solid var(--color-border-tertiary)',
              borderRadius: 'var(--border-radius-lg)', overflow: 'hidden',
            }}>
              <div style={{ padding: '16px 20px', display: 'flex', alignItems: 'center', gap: 16, cursor: 'pointer' }}
                onClick={() => setExpanded(e => ({ ...e, [c.id]: !e[c.id] }))}>
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--color-text-primary)' }}>{c.name}</span>
                    <Badge status={c.status} />
                    <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>{humanize(c.cycle_type)}</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginTop: 2, display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                    <span>Period: {c.review_period}</span>
                    {c.start_date && <span>{fmtDate(c.start_date)} – {fmtDate(c.end_date)}</span>}
                    <span>Reviews: {c.review_count}</span>
                    {c.review_count > 0 && <span>
                      With employee {c.self_pending_count ?? 0} · with manager {c.manager_pending_count ?? 0} · awaiting super admin {c.final_pending_count ?? 0} · approved {c.completed_count}
                    </span>}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  {isHR && c.status === 'draft' && (
                    <button onClick={e => { e.stopPropagation(); setPendingSend({ cycle: c, again: false }); }} style={{
                      padding: '5px 12px', background: '#10b981', color: '#fff',
                      border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600,
                      display: 'flex', alignItems: 'center', gap: 4,
                    }}>
                      <Play size={12} /> Activate &amp; send
                    </button>
                  )}
                  {isHR && c.status === 'active' && (
                    <button onClick={e => { e.stopPropagation(); setPendingSend({ cycle: c, again: true }); }} style={{
                      padding: '5px 12px', background: 'var(--color-primary)', color: '#fff',
                      border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600,
                      display: 'flex', alignItems: 'center', gap: 4,
                    }}>
                      <Send size={12} /> Send again
                    </button>
                  )}
                  {isHR && !['closed', 'completed', 'draft'].includes(c.status) && (
                    <button onClick={e => { e.stopPropagation(); setPendingClose(c.id); }} style={{
                      padding: '5px 12px', background: '#6b728018', color: '#6b7280',
                      border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12,
                    }}>
                      Close
                    </button>
                  )}
                  {isHR && c.status !== 'closed' && (
                    <button onClick={e => { e.stopPropagation(); openEdit(c); }} style={{
                      padding: 6, background: 'none', border: 'none', cursor: 'pointer',
                      color: 'var(--color-text-secondary)',
                    }}>
                      <Edit2 size={14} />
                    </button>
                  )}
                  {isHR && c.status === 'draft' && !Number(c.review_count) && (
                    <button onClick={e => { e.stopPropagation(); setPendingDelete(c.id); }} aria-label={`Delete ${c.name}`} title="Delete draft" style={{
                      padding: 6, background: 'none', border: 'none', cursor: 'pointer', color: '#ef4444',
                    }}>
                      <Trash2 size={14} />
                    </button>
                  )}
                  {expanded[c.id] ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                </div>
              </div>

              {expanded[c.id] && (
                <div style={{ borderTop: '0.5px solid var(--color-border-tertiary)', padding: '16px 20px', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 12 }}>
                  {[
                    { label: 'Self Review Deadline', value: c.self_review_deadline && fmtDate(c.self_review_deadline) },
                    { label: 'Manager Review Deadline', value: c.manager_review_deadline && fmtDate(c.manager_review_deadline) },
                    { label: 'Final Approval Deadline', value: c.calibration_deadline && fmtDate(c.calibration_deadline) },
                    { label: 'Start Date', value: c.start_date && fmtDate(c.start_date) },
                    { label: 'End Date', value: c.end_date && fmtDate(c.end_date) },
                    { label: 'Financial Year', value: c.financial_year },
                  ].map(d => d.value && (
                    <div key={d.label}>
                      <p style={{ fontSize: 11, color: 'var(--color-text-secondary)', margin: '0 0 2px' }}>{d.label}</p>
                      <p style={{ fontSize: 13, fontWeight: 500, margin: 0, color: 'var(--color-text-primary)' }}>{d.value}</p>
                    </div>
                  ))}
                  {c.description && (
                    <div style={{ gridColumn: '1 / -1' }}>
                      <p style={{ fontSize: 11, color: 'var(--color-text-secondary)', margin: '0 0 2px' }}>Description</p>
                      <p style={{ fontSize: 13, margin: 0, color: 'var(--color-text-primary)' }}>{c.description}</p>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
        </>
      )}
    </PageShell>
  );
}
