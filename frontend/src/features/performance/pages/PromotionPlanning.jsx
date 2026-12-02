import { useState, useEffect } from 'react';
import { RefreshCw, AlertCircle, X, Award, CheckCircle, Users, Plus, Edit2 } from 'lucide-react';
import { useAuth } from '@/context/AuthContext';
import api from '@/services/api/client';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import ListFilters, { matchesSearch, optionsFrom, fmtDate, apiError, humanize } from '../components/ListFilters';

const STATUS_COLOR = {
  draft:     { bg: '#6b728018', text: '#6b7280' },
  submitted: { bg: '#7c5cf018', text: '#7c5cf0' },
  approved:  { bg: '#10b98118', text: '#10b981' },
  rejected:  { bg: '#ef444418', text: '#ef4444' },
  processed: { bg: '#3b82f618', text: '#3b82f6' },
};
const STATUS_LABEL = { draft: 'Draft', submitted: 'Waiting for HR', approved: 'Approved — not applied', rejected: 'Rejected', processed: 'Applied' };

const inp = { background: 'var(--color-background)', border: '1px solid var(--color-border-tertiary)', borderRadius: 8, padding: '8px 12px', fontSize: 13, width: '100%', color: 'var(--color-text-primary)', boxSizing: 'border-box' };
const lbl = { fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: 4 };
const BLANK = { employee_id: '', proposed_designation: '', proposed_grade: '', proposed_department: '', effective_date: '', justification: '' };

/**
 * Promotion Planning (2026-11-26 audit).
 *
 * Recommendations come from two places: a manager ticking "Recommend for
 * promotion" in the manager review (it now files one here), or "New
 * recommendation" on this page (managers for their direct reports, HR for
 * anyone; the Eligibility tab pre-fills it). HR approves or rejects, then
 * "Apply" writes the new designation / grade / department to the employee.
 * The list, filters and edit all read and write live data.
 */
export default function PromotionPlanning() {
  const [openRow, setOpenRow] = useState(null);
  const { hasAnyRole } = useAuth();
  const isHR  = hasAnyRole('hr', 'hr_manager', 'super_admin', 'admin');

  const [tab, setTab]             = useState('pipeline');
  const [promos, setPromos]       = useState([]);
  const [eligible, setEligible]   = useState([]);
  const [people, setPeople]       = useState([]);
  const [deptList, setDeptList]   = useState([]);
  const [loading, setLoading]     = useState(true);
  const [error, setError]         = useState(null);
  const [notice, setNotice]       = useState(null);
  const [processing, setProcessing] = useState(null);
  const [pendingProcess, setPendingProcess] = useState(null);
  const [rejectModal, setRejectModal] = useState({ open: false, id: null, reason: '' });
  const [form, setForm]           = useState(null);   // null = closed; { ...BLANK, id? }
  const [saving, setSaving]       = useState(false);
  // Filters
  const [q, setQ] = useState('');
  const [fStatus, setFStatus] = useState('');
  const [fDept, setFDept] = useState('');
  const [eq, setEq] = useState('');
  const [eDept, setEDept] = useState('');
  const [eRec, setERec] = useState('');
  const [minRating, setMinRating] = useState('4');

  async function load() {
    setLoading(true);
    try {
      const promRes = await api.get('/performance/promotions');
      setPromos(promRes.data || []);
      if (isHR) {
        const eligRes = await api.get(`/performance/promotions/eligibility/check?min_rating=${minRating || 4}`).catch(() => ({ data: [] }));
        setEligible(eligRes.data || []);
      }
    } catch (e) { setError(apiError(e, 'Promotions could not be loaded')); }
    finally { setLoading(false); }
  }

  useEffect(() => { load(); }, [minRating]);
  useEffect(() => {
    // Who a recommendation can be for: direct reports (HR: everyone).
    api.get('/performance/my-team').then(r => setPeople(Array.isArray(r.data) ? r.data : [])).catch(() => setPeople([]));
    api.get('/admin/config/departments')
      .then(r => setDeptList(Array.isArray(r.data) ? r.data.map(d => d.name || d) : []))
      .catch(() => setDeptList([]));
  }, []);

  async function approve(id) {
    setProcessing(id);
    try { await api.patch(`/performance/promotions/${id}/approve`); setNotice('Approved — use Apply promotion to update the employee record'); load(); }
    catch (e) { setError(apiError(e, 'Could not approve')); }
    finally { setProcessing(null); }
  }

  async function confirmReject() {
    const { id, reason } = rejectModal;
    if (!reason.trim()) { setError('Give the reason for rejecting'); return; }
    setRejectModal({ open: false, id: null, reason: '' });
    setProcessing(id);
    try { await api.patch(`/performance/promotions/${id}/reject`, { rejection_reason: reason }); load(); }
    catch (e) { setError(apiError(e, 'Could not reject')); }
    finally { setProcessing(null); }
  }

  async function process() {
    if (!pendingProcess) return;
    const id = pendingProcess;
    setPendingProcess(null);
    setProcessing(id);
    try { await api.post(`/performance/promotions/${id}/process`); setNotice('Promotion applied to the employee record'); load(); }
    catch (e) { setError(apiError(e, 'Could not apply the promotion')); }
    finally { setProcessing(null); }
  }

  const openNew = (pre = {}) => { setError(null); setForm({ ...BLANK, ...pre }); };
  const openEdit = (p) => {
    setError(null);
    setForm({
      id: p.id, employee_id: String(p.employee_id), employee_name: p.employee_name,
      proposed_designation: p.proposed_designation || '', proposed_grade: p.proposed_grade || '',
      proposed_department: p.proposed_department || '', effective_date: p.effective_date?.slice(0, 10) || '',
      justification: p.justification || '',
    });
  };
  async function saveForm() {
    if (!form.id && !form.employee_id) { setError('Choose the employee'); return; }
    if (!form.proposed_designation.trim()) { setError('Give the proposed designation'); return; }
    setSaving(true);
    try {
      const body = {
        proposed_designation: form.proposed_designation.trim(),
        proposed_grade: form.proposed_grade || null,
        proposed_department: form.proposed_department || null,
        effective_date: form.effective_date || null,
        justification: form.justification || null,
      };
      if (form.id) await api.patch(`/performance/promotions/${form.id}`, body);
      else {
        const who = people.find(p => String(p.id) === String(form.employee_id));
        const elig = eligible.find(e => String(e.id) === String(form.employee_id));
        await api.post('/performance/promotions', { ...body, employee_id: Number(form.employee_id), performance_rating: elig?.avg_rating ?? null,
          current_designation: who?.designation, current_grade: who?.grade, current_department: who?.department });
      }
      setNotice(form.id ? 'Recommendation updated' : 'Recommendation sent to HR');
      setForm(null);
      setTab('pipeline');
      load();
    } catch (e) { setError(apiError(e, 'Could not save the recommendation')); }
    finally { setSaving(false); }
  }

  const tabs = [
    { key: 'pipeline', label: `Promotion Pipeline (${promos.length})` },
    ...(isHR ? [{ key: 'eligibility', label: 'Eligibility Check' }] : []),
  ];

  const shown = promos.filter(p => matchesSearch(q, p.employee_name, p.employee_code, p.current_designation, p.proposed_designation, p.department)
    && (!fStatus || p.status === fStatus) && (!fDept || p.department === fDept));
  const shownElig = eligible.filter(e => matchesSearch(eq, e.name, e.designation, e.department)
    && (!eDept || e.department === eDept)
    && (!eRec || (eRec === 'yes' ? e.already_recommended : !e.already_recommended)));
  const formFor = form && (people.find(p => String(p.id) === String(form.employee_id)) || eligible.find(e => String(e.id) === String(form.employee_id)));

  return (
    <PageShell dock={
      <PageHero
        icon={Award}
        eyebrow="Performance"
        title="Promotion Planning"
        subtitle="Recommend → HR approves → apply to the employee record"
        actions={people.length > 0 && (
          <button className="plh-cta" onClick={() => openNew()}><Plus size={15} /> New recommendation</button>
        )}
      />
    }>

      <ConfirmDialog
        open={!!pendingProcess}
        title="Apply Promotion"
        message="Apply this promotion to the employee record? This will update designation and grade."
        confirmLabel="Apply"
        variant="warning"
        onConfirm={process}
        onCancel={() => setPendingProcess(null)}
      />

      {rejectModal.open && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div role="dialog" aria-label="Reject promotion" style={{ background: 'var(--color-background, #fff)', borderRadius: 12, padding: 24, width: 400, maxWidth: 'calc(100vw - 32px)', boxShadow: '0 8px 32px rgba(0,0,0,0.2)' }}>
            <h3 style={{ margin: '0 0 12px', fontSize: 16, fontWeight: 700 }}>Rejection Reason *</h3>
            <textarea autoFocus rows={3} style={{ ...inp, resize: 'vertical' }} placeholder="Why is this recommendation rejected?"
              value={rejectModal.reason} onChange={e => setRejectModal(m => ({ ...m, reason: e.target.value }))} />
            <div style={{ display: 'flex', gap: 8, marginTop: 16, justifyContent: 'flex-end' }}>
              <button onClick={() => setRejectModal({ open: false, id: null, reason: '' })} className="pulse-btn-secondary">Cancel</button>
              <button onClick={confirmReject} disabled={!rejectModal.reason.trim()} style={{ padding: '8px 16px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 600, cursor: 'pointer', opacity: rejectModal.reason.trim() ? 1 : 0.5 }}>Reject</button>
            </div>
          </div>
        </div>
      )}

      {form && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={() => setForm(null)}>
          <div role="dialog" aria-label={form.id ? 'Edit promotion recommendation' : 'New promotion recommendation'} onClick={e => e.stopPropagation()}
            style={{ background: 'var(--color-background, #fff)', borderRadius: 12, padding: 24, width: 560, maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100vh - 48px)', overflowY: 'auto', boxShadow: '0 8px 32px rgba(0,0,0,0.2)' }}>
            <h3 style={{ margin: '0 0 16px', fontSize: 16, fontWeight: 700 }}>{form.id ? `Edit recommendation — ${form.employee_name}` : 'New promotion recommendation'}</h3>
            {error && <div role="alert" style={{ background: '#fef2f2', color: '#991b1b', padding: '8px 12px', borderRadius: 8, fontSize: 13, marginBottom: 12 }}>{error}</div>}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
              {!form.id && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={lbl} htmlFor="pp-emp">Employee *</label>
                  <select id="pp-emp" style={inp} value={form.employee_id} onChange={e => setForm(f => ({ ...f, employee_id: e.target.value }))}>
                    <option value="">Choose…</option>
                    {people.map(p => <option key={p.id} value={p.id}>{p.name}{p.designation ? ` — ${p.designation}` : ''}{p.department ? ` (${p.department})` : ''}</option>)}
                  </select>
                </div>
              )}
              {formFor && (
                <p style={{ gridColumn: '1 / -1', margin: 0, fontSize: 12, color: 'var(--color-text-secondary)' }}>
                  Now: <b>{formFor.designation || '—'}</b> · grade {formFor.grade || '—'} · {formFor.department || '—'}
                </p>
              )}
              <div><label style={lbl} htmlFor="pp-des">Proposed designation *</label>
                <input id="pp-des" style={inp} value={form.proposed_designation} onChange={e => setForm(f => ({ ...f, proposed_designation: e.target.value }))} placeholder="e.g. Senior Engineer" /></div>
              <div><label style={lbl} htmlFor="pp-grade">Proposed grade</label>
                <input id="pp-grade" style={inp} value={form.proposed_grade} onChange={e => setForm(f => ({ ...f, proposed_grade: e.target.value }))} placeholder="Leave blank to keep the grade" /></div>
              <div><label style={lbl} htmlFor="pp-dept">Move to department</label>
                <select id="pp-dept" style={inp} value={form.proposed_department} onChange={e => setForm(f => ({ ...f, proposed_department: e.target.value }))}>
                  <option value="">Same department</option>
                  {deptList.map(d => <option key={d} value={d}>{d}</option>)}
                </select></div>
              <div><label style={lbl} htmlFor="pp-eff">Effective from</label>
                <input id="pp-eff" type="date" style={inp} value={form.effective_date} onChange={e => setForm(f => ({ ...f, effective_date: e.target.value }))} /></div>
              <div style={{ gridColumn: '1 / -1' }}><label style={lbl} htmlFor="pp-why">Justification</label>
                <textarea id="pp-why" rows={3} style={{ ...inp, resize: 'vertical' }} value={form.justification} onChange={e => setForm(f => ({ ...f, justification: e.target.value }))} placeholder="Why this person is ready for the new role" /></div>
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 18, justifyContent: 'flex-end' }}>
              <button className="pulse-btn-secondary" onClick={() => setForm(null)}>Cancel</button>
              <button className="pulse-btn-primary" onClick={saveForm} disabled={saving}>{saving ? 'Saving…' : form.id ? 'Save changes' : 'Send to HR'}</button>
            </div>
          </div>
        </div>
      )}

      <div style={{ display: 'flex', gap: 0, marginBottom: 20, borderBottom: '1px solid var(--color-border-tertiary)' }}>
        {tabs.map(t => (
          <button key={t.key} onClick={() => setTab(t.key)} style={{
            padding: '8px 20px', border: 'none', background: 'none', cursor: 'pointer', fontSize: 13,
            fontWeight: tab === t.key ? 600 : 400,
            color: tab === t.key ? 'var(--color-primary)' : 'var(--color-text-secondary)',
            borderBottom: tab === t.key ? '2px solid var(--color-primary)' : '2px solid transparent',
            marginBottom: -1,
          }}>{t.label}</button>
        ))}
      </div>

      {notice && (
        <div role="status" style={{ background: '#10b98118', color: '#047857', padding: '10px 14px', borderRadius: 8, marginBottom: 16, fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
          <CheckCircle size={15} /> {notice}
          <button onClick={() => setNotice(null)} aria-label="Dismiss" style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', color: '#047857' }}><X size={14} /></button>
        </div>
      )}
      {error && !form && (
        <div role="alert" style={{ background: '#ef444418', color: '#ef4444', padding: '10px 14px', borderRadius: 8, marginBottom: 16, fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
          <AlertCircle size={15} /> {error}
          <button onClick={() => setError(null)} aria-label="Dismiss" style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', color: '#ef4444' }}><X size={14} /></button>
        </div>
      )}

      {loading ? (
        <div style={{ textAlign: 'center', padding: 48 }}><RefreshCw size={18} style={{ animation: 'spin 1s linear infinite', color: 'var(--color-primary)' }} /></div>
      ) : tab === 'pipeline' ? (
        promos.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 48, background: 'var(--color-background-secondary)', borderRadius: 12, border: '0.5px solid var(--color-border-tertiary)', color: 'var(--color-text-secondary)' }}>
            <Award size={36} style={{ marginBottom: 12, opacity: 0.4 }} />
            <p style={{ margin: 0, fontWeight: 500 }}>No promotion recommendations yet</p>
            <p style={{ margin: '4px 0 0', fontSize: 13 }}>A manager ticks “Recommend for promotion” in the manager review, or use New recommendation above.</p>
          </div>
        ) : (
          <>
            <ListFilters search={q} onSearch={setQ} placeholder="Search employee, code or designation…" noun="recommendation"
              selects={[
                { key: 'status', label: 'Status', value: fStatus, onChange: setFStatus, allLabel: 'All statuses',
                  options: optionsFrom(promos, p => p.status, s => STATUS_LABEL[s] || humanize(s)) },
                { key: 'dept', label: 'Department', value: fDept, onChange: setFDept, allLabel: 'All departments',
                  options: optionsFrom(promos, p => p.department) },
              ]}
              shown={shown.length} total={promos.length} onClear={() => { setQ(''); setFStatus(''); setFDept(''); }} />
            {shown.length === 0 ? <p style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-secondary)', fontSize: 13 }}>No recommendation matches these filters.</p> : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {shown.map(p => {
                const sc = STATUS_COLOR[p.status] || STATUS_COLOR.draft;
                return (
                  <div key={p.id} style={{ background: 'var(--color-background-secondary)', border: '0.5px solid var(--color-border-tertiary)', borderRadius: 12, padding: '16px 20px' }}>
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
                      <div style={{ flex: '1 1 320px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--color-text-primary)' }}>{p.employee_name}</span>
                          {p.employee_code && <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>{p.employee_code}</span>}
                          <span style={{ background: sc.bg, color: sc.text, padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 600 }}>{STATUS_LABEL[p.status] || p.status}</span>
                          {p.review_id && <span style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>from the appraisal</span>}
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 8, fontSize: 13 }}>
                          <div><span style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>Department</span>
                            <p style={{ margin: 0, fontWeight: 500 }}>{p.department || '—'}{p.proposed_department && p.proposed_department !== p.department ? ` → ${p.proposed_department}` : ''}</p></div>
                          <div><span style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>Current designation</span>
                            <p style={{ margin: 0, fontWeight: 500 }}>{p.current_designation || '—'}</p></div>
                          <div><span style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>Proposed designation →</span>
                            <p style={{ margin: 0, fontWeight: 600, color: '#10b981' }}>{p.proposed_designation}</p></div>
                          <div><span style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>Grade</span>
                            <p style={{ margin: 0, fontWeight: 500 }}>{p.current_grade || '—'}{p.proposed_grade ? <> → <strong style={{ color: '#10b981' }}>{p.proposed_grade}</strong></> : ''}</p></div>
                          {p.performance_rating != null && (
                            <div><span style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>Performance rating</span>
                              <p style={{ margin: 0, fontWeight: 600 }}>{Number(p.performance_rating)} / 5</p></div>
                          )}
                          <div><span style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>Effective from</span>
                            <p style={{ margin: 0, fontWeight: 500 }}>{fmtDate(p.effective_date)}</p></div>
                          <div><span style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>Recommended by</span>
                            <p style={{ margin: 0, fontWeight: 500 }}>{p.submitted_by_name || '—'}</p></div>
                          {p.approved_by_name && (
                            <div><span style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>{p.status === 'rejected' ? 'Rejected by' : 'Approved by'}</span>
                              <p style={{ margin: 0, fontWeight: 500 }}>{p.approved_by_name}{p.approved_at ? ` · ${fmtDate(p.approved_at)}` : ''}</p></div>
                          )}
                        </div>
                        {p.justification && <p style={{ margin: '8px 0 0', fontSize: 13, color: 'var(--color-text-secondary)', fontStyle: 'italic' }}>{p.justification}</p>}
                        {p.rejection_reason && <p style={{ margin: '8px 0 0', fontSize: 13, color: '#ef4444' }}>Rejection: {p.rejection_reason}</p>}
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {['draft', 'submitted'].includes(p.status) && (
                          <button onClick={() => openEdit(p)} disabled={processing === p.id} style={{ padding: '6px 14px', background: 'var(--color-background)', color: 'var(--color-primary)', border: '1px solid var(--color-primary)', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}><Edit2 size={11} /> Edit</button>
                        )}
                        {isHR && p.status === 'submitted' && (
                          <>
                            <button onClick={() => approve(p.id)} disabled={processing === p.id} style={{ padding: '6px 14px', background: '#10b98118', color: '#10b981', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>Approve</button>
                            <button onClick={() => setRejectModal({ open: true, id: p.id, reason: '' })} disabled={processing === p.id} style={{ padding: '6px 14px', background: '#ef444418', color: '#ef4444', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12 }}>Reject</button>
                          </>
                        )}
                        {isHR && p.status === 'approved' && !p.grade_updated && (
                          <>
                            <button onClick={() => setPendingProcess(p.id)} disabled={processing === p.id} style={{ padding: '6px 14px', background: '#3b82f618', color: '#3b82f6', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>Apply Promotion</button>
                            <button onClick={() => setRejectModal({ open: true, id: p.id, reason: '' })} disabled={processing === p.id} style={{ padding: '6px 14px', background: '#ef444418', color: '#ef4444', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12 }}>Withdraw</button>
                          </>
                        )}
                        {p.status === 'processed' && (
                          <span style={{ fontSize: 11, color: '#10b981', display: 'flex', alignItems: 'center', gap: 4 }}><CheckCircle size={11} /> Applied {p.grade_updated_at ? fmtDate(p.grade_updated_at) : ''}</span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
            )}
          </>
        )
      ) : (
        /* Eligibility Check */
        <>
          <ListFilters search={eq} onSearch={setEq} placeholder="Search employee or designation…" noun="employee"
            selects={[
              { key: 'dept', label: 'Department', value: eDept, onChange: setEDept, allLabel: 'All departments', options: optionsFrom(eligible, e => e.department) },
              { key: 'rec', label: 'Recommended', value: eRec, onChange: setERec, allLabel: 'Recommended or not',
                options: [{ value: 'no', label: 'Not recommended yet' }, { value: 'yes', label: 'Already recommended' }] },
            ]}
            shown={shownElig.length} total={eligible.length} onClear={() => { setEq(''); setEDept(''); setERec(''); }}>
            <label style={{ fontSize: 12, color: 'var(--color-text-secondary)', display: 'flex', alignItems: 'center', gap: 6 }}>
              Avg rating ≥
              <select value={minRating} onChange={e => setMinRating(e.target.value)} aria-label="Minimum average rating"
                style={{ padding: '7px 10px', border: '1px solid var(--color-border-tertiary)', borderRadius: 8, fontSize: 13 }}>
                {['3', '3.5', '4', '4.5'].map(v => <option key={v} value={v}>{v}</option>)}
              </select>
            </label>
          </ListFilters>
          {shownElig.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 48, background: 'var(--color-background-secondary)', borderRadius: 12, border: '0.5px solid var(--color-border-tertiary)', color: 'var(--color-text-secondary)' }}>
              <Users size={36} style={{ marginBottom: 12, opacity: 0.4 }} />
              <p style={{ margin: 0 }}>{eligible.length ? 'Nobody matches these filters' : `No employee has an average approved rating of ${minRating} or more`}</p>
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <p style={{ fontSize: 13, color: 'var(--color-text-secondary)', marginBottom: 12 }}>Employees whose average rating across approved appraisals is {minRating} or more</p>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--color-border-tertiary)' }}>
                    {['Employee', 'Department', 'Designation', 'Grade', 'Avg Rating', 'Reviews', 'Years in Company', 'Recommended?'].map(h => (
                      <th key={h} style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600, color: 'var(--color-text-secondary)', fontSize: 12, whiteSpace: 'nowrap' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shownElig.map((e) => (
                    <tr key={e.id} {...rowOpen(() => setOpenRow(e), { borderBottom: '0.5px solid var(--color-border-tertiary)' })}>
                      <td style={{ padding: '10px 12px', fontWeight: 500 }}>{e.name}</td>
                      <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)' }}>{e.department || '—'}</td>
                      <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)' }}>{e.designation || '—'}</td>
                      <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)' }}>{e.grade || '—'}</td>
                      <td style={{ padding: '10px 12px' }}>
                        <span style={{ background: '#10b98118', color: '#10b981', padding: '2px 8px', borderRadius: 12, fontWeight: 600, fontSize: 12 }}>{e.avg_rating}</span>
                      </td>
                      <td style={{ padding: '10px 12px' }}>{e.review_count}</td>
                      <td style={{ padding: '10px 12px' }}>{e.years_with_company != null ? `${Number(e.years_with_company).toFixed(0)} yrs` : '—'}</td>
                      <td style={{ padding: '10px 12px' }}>
                        {e.already_recommended ? (
                          <span style={{ fontSize: 11, color: '#10b981', display: 'flex', alignItems: 'center', gap: 4 }}><CheckCircle size={11} /> Recommended</span>
                        ) : (
                          <button onClick={() => openNew({ employee_id: String(e.id) })} style={{ padding: '4px 10px', background: 'var(--color-primary)', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>Recommend</button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      {openRow && <RecordDialog title={openRow.name} subtitle={[openRow.designation, openRow.department].filter(Boolean).join(' · ')} record={openRow} onClose={() => setOpenRow(null)}
        actions={<button className="pulse-btn-primary" onClick={() => { const id = openRow.id; setOpenRow(null); openNew({ employee_id: String(id) }); }}>Recommend</button>} />}
    </PageShell>
  );
}
