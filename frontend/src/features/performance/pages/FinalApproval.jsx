/**
 * Final Approval — the last step of the annual appraisal (owner, 2026-11-25:
 * "first feedback collected from the employees about their last year's
 * achievement, then reviewed by the manager, and then it will come back to the
 * super admin").
 *
 * Every review of the chosen cycle with where it stands. Reviews the manager
 * has submitted wait here for the super admin, who reads the self-review, the
 * manager's review and the default marks, then approves (optionally with a
 * calibrated rating) or sends it back to the manager with a reason. An
 * employee with no reporting manager is reviewed and approved here directly.
 * HR and admins can look; only the super admin decides.
 *
 * 2026-11-26 (owner): the review is out of 100 — 50 system marks + 50 manager
 * behaviour marks — and the super admin also decides the HIKE here, after
 * looking at every past salary revision and hike (% and amount). Approving
 * with a hike sends an approved increment to Finance (finance_manager +
 * payroll_admin are notified), who push it to payroll from Increment Planning.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle, Clock, Send, Undo2, X } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { PageHero, PageShell, rowOpen } from '@/components/pulse-ui';
import ReviewScorecard from '../components/ReviewScorecard';
import BehaviourMarks, { TotalLine, behaviourTotal, appraisalTotal, ratingFromTotal, systemWithManual } from '../components/BehaviourMarks';
import SalaryHike from '../components/SalaryHike';
import FeedbackSummary from '../components/FeedbackSummary';
import { submitErrorMessage } from '../submitErrorMessage';
import ListFilters, { matchesSearch, optionsFrom } from '../components/ListFilters';
import './PerformanceReviews.css';

const STAGES = [
  { id: 'manager_submitted', label: 'Waiting for you', color: '#d97706' },
  { id: 'self_submitted', label: 'With the manager', color: '#6366f1' },
  { id: 'self_pending', label: 'With the employee', color: '#7c5cf0' },
  { id: 'completed', label: 'Approved', color: '#16a34a' },
];
const stageOf = (s) => (['self_review_pending', 'pending', 'draft'].includes(s) ? 'self_pending' : s);
const n = (v) => (v == null || v === '' ? '—' : `${Number(v)}`);

export default function FinalApproval() {
  const toast = useToast();
  const [cycles, setCycles] = useState([]);
  const [cycleId, setCycleId] = useState('');
  const [rows, setRows] = useState([]);
  const [canDecide, setCanDecide] = useState(false);
  const [stage, setStage] = useState('manager_submitted');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(null);
  const [q, setQ] = useState('');
  const [fDept, setFDept] = useState('');
  const [fMgr, setFMgr] = useState('');

  useEffect(() => {
    api.get('/performance/cycles').then((r) => {
      const list = r.data || [];
      setCycles(list);
      const active = list.find((c) => c.status === 'active') || list[0];
      setCycleId(active ? String(active.id) : '');
    }).catch(() => setCycles([]));
  }, []);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const r = await api.get('/performance/approval-queue', { params: cycleId ? { cycle_id: cycleId } : {} });
      setRows(r.data?.rows || []);
      setCanDecide(!!r.data?.can_decide);
    } catch (e) {
      setError(submitErrorMessage(e, 'The reviews could not be loaded'));
    } finally { setLoading(false); }
  }, [cycleId]);
  useEffect(() => { load(); }, [load]);

  const counts = useMemo(() => {
    const c = {};
    for (const r of rows.filter((x) => matchesSearch(q, x.employee_name, x.office_id, x.designation, x.department, x.manager_name)
      && (!fDept || x.department === fDept) && (!fMgr || (fMgr === '__none' ? !x.manager_name : x.manager_name === fMgr)))) {
      c[stageOf(r.status)] = (c[stageOf(r.status)] || 0) + 1;
    }
    return c;
  }, [rows, q, fDept, fMgr]);
  // Search + department + manager filter the list; the stage chips count within them.
  const base = rows.filter((r) => matchesSearch(q, r.employee_name, r.office_id, r.designation, r.department, r.manager_name)
    && (!fDept || r.department === fDept) && (!fMgr || (fMgr === '__none' ? !r.manager_name : r.manager_name === fMgr)));
  const shown = base.filter((r) => stage === 'all' || stageOf(r.status) === stage);

  return (
    <PageShell dock={
      <PageHero
        icon={CheckCircle}
        eyebrow="Performance"
        title="Final Approval"
        subtitle="Employee self-review → manager review → your approval"
        actions={
          <select value={cycleId} onChange={(e) => setCycleId(e.target.value)} aria-label="Review cycle"
            style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid #e5e7eb', fontSize: 13 }}>
            {cycles.length === 0 && <option value="">No review cycles</option>}
            {cycles.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.status})</option>)}
          </select>
        }
      />
    }>
      {!canDecide && !loading && (
        <div style={{ background: '#eff6ff', color: '#1e40af', padding: '10px 14px', borderRadius: 8, fontSize: 13, marginBottom: 12 }}>
          You can follow the appraisals here. Approving or sending back is the super admin&apos;s decision.
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
        {[...STAGES, { id: 'all', label: 'All', color: '#374151' }].map((s) => {
          const count = s.id === 'all' ? base.length : (counts[s.id] || 0);
          const on = stage === s.id;
          return (
            <button key={s.id} onClick={() => setStage(s.id)}
              style={{ padding: '7px 14px', borderRadius: 20, fontSize: 13, fontWeight: 600, cursor: 'pointer',
                border: `1px solid ${on ? s.color : '#e5e7eb'}`, background: on ? s.color : '#fff', color: on ? '#fff' : s.color }}>
              {s.label} ({count})
            </button>
          );
        })}
      </div>

      {rows.length > 0 && (
        <ListFilters search={q} onSearch={setQ} placeholder="Search employee, code, manager…" noun="review"
          selects={[
            { key: 'dept', label: 'Department', value: fDept, onChange: setFDept, allLabel: 'All departments', options: optionsFrom(rows, (r) => r.department) },
            { key: 'mgr', label: 'Manager', value: fMgr, onChange: setFMgr, allLabel: 'All managers',
              options: [{ value: '__none', label: 'No manager (you review)' }, ...optionsFrom(rows, (r) => r.manager_name)] },
          ]}
          shown={shown.length} total={rows.length} onClear={() => { setQ(''); setFDept(''); setFMgr(''); }} />
      )}
      {error && <div role="alert" style={{ background: '#fef2f2', color: '#991b1b', padding: '10px 14px', borderRadius: 8, fontSize: 13, marginBottom: 12 }}>{error}</div>}

      <div style={{ background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr style={{ background: '#faf9ff', textAlign: 'left' }}>
              {['Employee', 'Manager', 'Self', 'Marks / 100', 'Final rating', 'Hike', 'Status', ''].map((h) => (
                <th key={h} style={{ padding: '10px 12px', fontWeight: 600, color: '#6b7280', whiteSpace: 'nowrap' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={8} style={{ padding: 30, textAlign: 'center', color: '#9ca3af' }}>Loading…</td></tr>
            ) : shown.length === 0 ? (
              <tr><td colSpan={8} style={{ padding: 30, textAlign: 'center', color: '#9ca3af' }}>
                {rows.length === 0 ? 'No reviews in this cycle yet. Activate the cycle in Cycles & Goals → Review Cycles to send it out.' : base.length === 0 ? 'No review matches these filters.' : 'Nothing at this stage.'}
              </td></tr>
            ) : shown.map((r) => {
              const st = STAGES.find((s) => s.id === stageOf(r.status));
              const noManager = !r.manager_name;
              return (
                <tr key={r.id} {...rowOpen(() => setOpen(r), { borderTop: '1px solid #f3f4f6' })}>
                  <td style={{ padding: '10px 12px' }}>
                    <div style={{ fontWeight: 600 }}>{r.employee_name}</div>
                    <div style={{ fontSize: 11, color: '#6b7280' }}>{[r.office_id, r.designation, r.department].filter(Boolean).join(' · ')}</div>
                  </td>
                  <td style={{ padding: '10px 12px' }}>{r.manager_name || <span style={{ color: '#d97706' }}>None — you review</span>}</td>
                  <td style={{ padding: '10px 12px' }}>{n(r.self_rating)}</td>
                  <td style={{ padding: '10px 12px' }}>{n(r.total_marks)}</td>
                  <td style={{ padding: '10px 12px' }}>{n(r.calibrated_rating ?? r.final_rating)}</td>
                  <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                    {r.approved_hike_pct != null ? `${Number(r.approved_hike_pct)}%`
                      : Number(r.salary_revision_percentage) > 0 ? <span style={{ color: '#6b7280' }}>{Number(r.salary_revision_percentage)}% asked</span> : '—'}
                  </td>
                  <td style={{ padding: '10px 12px' }}>
                    <span className="prf-team-chip" style={{ color: st?.color, borderColor: st?.color }}>
                      {r.status === 'completed' ? <CheckCircle size={12} /> : <Clock size={12} />} {st?.label || r.status}
                      {r.returned_at && r.status === 'self_submitted' ? ' (sent back)' : ''}
                    </span>
                  </td>
                  <td style={{ padding: '10px 12px', textAlign: 'right' }}>
                    <button className={r.status === 'manager_submitted' || (noManager && r.status === 'self_submitted') ? 'prf-btn-primary' : 'prf-btn-ghost'}
                      onClick={() => setOpen(r)}>
                      {canDecide && r.status === 'manager_submitted' ? 'Review & approve'
                        : canDecide && noManager && r.status === 'self_submitted' ? 'Review directly' : 'Open'}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {open && <Decision review={open} canDecide={canDecide} onClose={() => setOpen(null)}
        onDone={(msg) => { toast.success(msg); setOpen(null); load(); }} onError={(m) => toast.error(m)} />}
    </PageShell>
  );
}

/** Default hike date: the day after the cycle ends, else the 1st of next month. */
function defaultHikeDate(r) {
  if (r.cycle_end_date) {
    const d = new Date(`${r.cycle_end_date}T00:00:00`); d.setDate(d.getDate() + 1);
    return d.toLocaleDateString('en-CA');
  }
  const d = new Date(); d.setMonth(d.getMonth() + 1, 1);
  return d.toLocaleDateString('en-CA');
}

const INCREMENT_STATE = {
  approved: 'Sent to Finance — waiting to be pushed to payroll',
  processed: 'Pushed to payroll',
  rejected: 'Withdrawn',
};

function Decision({ review: r, canDecide, onClose, onDone, onError }) {
  const direct = !r.manager_name && r.status === 'self_submitted';
  const [card, setCard] = useState(null);
  // Starts from the CALIBRATED rating when Calibration set one: it used to start
  // from the manager's, so approving untouched sent no calibrated rating and
  // wiped the session's (2026-11-26).
  const startRating = r.calibrated_rating ?? r.final_rating;
  const [rating, setRating] = useState(!direct && startRating != null ? String(Number(startRating)) : '');
  const [stars, setStars] = useState({});
  const [manual, setManual] = useState({});
  const [comments, setComments] = useState(r.hr_comments || '');
  const [note, setNote] = useState('');
  const [mode, setMode] = useState('approve');
  const [busy, setBusy] = useState(false);
  const [hike, setHike] = useState(r.approved_hike_pct != null ? String(Number(r.approved_hike_pct))
    : Number(r.salary_revision_percentage) > 0 ? String(Number(r.salary_revision_percentage)) : '');
  const [hikeFrom, setHikeFrom] = useState(r.hike_effective_date || defaultHikeDate(r));
  const canApprove = canDecide && (r.status === 'manager_submitted' || direct);

  // Direct review (no manager): the super admin gives the behaviour marks too.
  const directMgr = direct ? behaviourTotal(card?.behaviour_params, stars) : null;
  const directSys = direct ? systemWithManual(card, manual) : { system: null, missing: [] };
  const directSuggested = direct ? ratingFromTotal(appraisalTotal(directSys.system, directMgr)) : null;

  const approve = async () => {
    const v = rating === '' ? (direct ? directSuggested : null) : Number(rating);
    if (direct) {
      const missing = (card?.behaviour_params || []).find((p) => !stars[p.key]);
      if (!card) { onError('Wait for the system marks to load'); return; }
      if (directSys.missing.length) { onError(`"${directSys.missing[0].label}" has no data — rate it 1 to 5 or mark it Not applicable`); return; }
      if (missing) { onError(`Rate "${missing.label}" from 1 to 5`); return; }
    }
    if (v != null && !(v >= 1 && v <= 5)) { onError('The rating must be from 1 to 5'); return; }
    if (hike === '' || !(Number(hike) >= 0 && Number(hike) <= 100)) { onError('Enter the hike % (0 for no hike)'); return; }
    if (Number(hike) > 0 && !hikeFrom) { onError('Give the date the hike applies from'); return; }
    setBusy(true);
    try {
      if (direct) {
        // No reporting manager: the super admin's review is the manager review.
        const changed = v != null && v !== directSuggested;
        await api.post(`/performance/reviews/${r.id}/manager-review`, {
          behaviour_stars: stars,
          system_manual: manual,
          final_rating: changed ? Math.round(v * 10) / 10 : null,
          manager_comments: comments || (changed ? 'Rating set at final approval' : null),
        });
      }
      const calibrated = !direct && v != null && v !== Number(r.final_rating) ? v : null;
      const { data: done } = await api.post(`/performance/reviews/${r.id}/finalize`, {
        calibrated_rating: calibrated, hr_comments: comments || null,
        hike_pct: Number(hike), hike_effective_date: Number(hike) > 0 ? hikeFrom : null,
      });
      if (Number(hike) > 0 && done?.proposal_error) {
        onError(`Approved, but the salary proposal could not be prepared: ${done.proposal_error}. It is listed in Payroll → Salary Structure.`);
      }
      onDone(Number(hike) > 0
        ? (done?.proposal_id ? `${r.employee_name}'s appraisal approved — ${Number(hike)}% hike sent to Finance for approval`
          : `${r.employee_name}'s appraisal approved — ${Number(hike)}% hike recorded`)
        : `${r.employee_name}'s appraisal approved (no hike)`);
    } catch (e) { onError(submitErrorMessage(e, 'Could not approve')); } finally { setBusy(false); }
  };
  const sendBack = async () => {
    if (!note.trim()) { onError('Say what the manager should look at again'); return; }
    setBusy(true);
    try {
      await api.post(`/performance/reviews/${r.id}/return`, { note });
      onDone(`Sent back to ${r.manager_name || 'the manager'}`);
    } catch (e) { onError(submitErrorMessage(e, 'Could not send it back')); } finally { setBusy(false); }
  };

  const block = (label, text) => text ? <p style={{ margin: '4px 0' }}><b>{label}:</b> {text}</p> : null;
  const reviewed = r.manager_submitted_at && r.status !== 'self_submitted';
  const mgrRows = Array.isArray(r.manager_marks) ? r.manager_marks : null;
  return (
    <>
      <div className="prf-overlay" onClick={onClose} />
      <div className="prf-mgr-modal" role="dialog" aria-label={`Appraisal of ${r.employee_name}`} style={{ width: 820 }}>
        <div className="prf-mgr-modal-hd">
          <div>
            <h3 style={{ color: '#fff' }}>{r.employee_name}</h3>
            <p className="prf-drawer-sub">{r.cycle_name || r.review_period} · manager: {r.manager_name || 'none'}</p>
          </div>
          <button className="prf-drawer-close" onClick={onClose} aria-label="Close"><X size={20} /></button>
        </div>
        <div className="prf-mgr-modal-body">
          <section className="prf-self-summary">
            <label className="prf-field-label">1 · Employee&apos;s self-review</label>
            {r.self_submitted_at ? <>
              <p style={{ margin: '4px 0' }}><b>Self rating:</b> {n(r.self_rating)} / 5</p>
              {block('Achievements', r.achievements)}
              {block('Challenges', r.challenges)}
              {block('Learnings', r.learnings)}
              {block('Next year', r.next_goals)}
            </> : <p>Not submitted yet.</p>}
          </section>

          <FeedbackSummary employeeId={r.employee_id} reviewId={r.id} label="360° feedback from colleagues" />

          <label className="prf-field-label" style={{ margin: '6px 0 -4px' }}>2 · Marks out of 100</label>
          {direct && canApprove
            ? <ReviewScorecard reviewId={r.id} onLoaded={setCard} manual={manual} onManual={setManual} />
            : <ReviewScorecard reviewId={r.id} onLoaded={setCard} saved={reviewed && r.scorecard?.parts ? r.scorecard : null} />}
          {reviewed && mgrRows ? (
            <BehaviourMarks rows={mgrRows} total={r.manager_marks_total != null ? Number(r.manager_marks_total) : null} />
          ) : direct && canApprove ? (
            <BehaviourMarks params={card?.behaviour_params || []} stars={stars} onChange={setStars} />
          ) : reviewed ? (
            <section className="prf-self-summary"><label className="prf-field-label">B · Manager&apos;s marks</label>
              <p>Reviewed before behaviour marks were introduced{r.behavioral_score != null ? ` — behaviour score ${n(r.behavioral_score)} / 100` : ''}.</p></section>
          ) : null}
          {((reviewed && mgrRows) || (direct && canApprove)) && (
            <TotalLine
              systemMarks={reviewed ? (r.system_marks_total != null ? Number(r.system_marks_total) : card?.system_marks ?? null) : directSys.system}
              managerMarks={reviewed ? (r.manager_marks_total != null ? Number(r.manager_marks_total) : null) : directMgr}
              finalRating={reviewed ? Number(r.calibrated_rating ?? r.final_rating) : null} />
          )}

          <section className="prf-self-summary">
            <label className="prf-field-label">3 · Manager&apos;s review</label>
            {reviewed ? <>
              <p style={{ margin: '4px 0' }}><b>Final rating given:</b> {n(r.final_rating)} / 5</p>
              {r.calibrated_rating != null && r.status !== 'completed' && Number(r.calibrated_rating) !== Number(r.final_rating) && (
                <p style={{ margin: '4px 0', color: '#6B3FDB' }}><b>Calibrated to:</b> {n(r.calibrated_rating)} / 5 (Talent Decisions → Calibration)</p>
              )}
              {block('Comments', r.manager_comments)}
              {r.promotion_recommendation && <p style={{ margin: '4px 0' }}><b>Recommended for promotion</b></p>}
              {block('Suggested hike', Number(r.salary_revision_percentage) > 0 ? `${n(r.salary_revision_percentage)}%` : 'None')}
            </> : <p>{direct ? 'No reporting manager — you review this one directly.' : 'Not reviewed by the manager yet.'}</p>}
            {r.returned_at && r.return_note && block('You sent it back', r.return_note)}
          </section>

          {r.status === 'completed' && (
            <section className="prf-self-summary" style={{ borderColor: '#16a34a' }}>
              <label className="prf-field-label">Approved</label>
              <p style={{ margin: '4px 0' }}><b>Final:</b> {n(r.calibrated_rating ?? r.final_rating)} / 5
                {r.approved_hike_pct != null && <> · <b>Hike:</b> {Number(r.approved_hike_pct) > 0 ? `${n(r.approved_hike_pct)}% from ${r.hike_effective_date}` : 'none'}</>}</p>
              {r.increment_status && block('Increment', r.increment_proposal_id || r.increment_synced ? 'Pushed to payroll' : INCREMENT_STATE[r.increment_status] || r.increment_status)}
              {block('Comments', r.hr_comments)}
            </section>
          )}

          {(canApprove || r.status === 'completed') && (
            <SalaryHike reviewId={r.id} editable={canApprove && mode === 'approve'}
              hike={hike} onHike={setHike} hikeFrom={hikeFrom} onHikeFrom={setHikeFrom} />
          )}

          {canApprove && (
            <section>
              <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                <button className={mode === 'approve' ? 'prf-btn-primary' : 'prf-btn-ghost'} onClick={() => setMode('approve')}><CheckCircle size={14} /> Approve</button>
                {!direct && <button className={mode === 'return' ? 'prf-btn-primary' : 'prf-btn-ghost'} onClick={() => setMode('return')}><Undo2 size={14} /> Send back to manager</button>}
              </div>
              {mode === 'approve' ? <>
                <label className="prf-field-label">{direct ? `Final rating (1–5) — blank = the suggested ${directSuggested ?? '—'}` : 'Final rating (1–5) — change it only to calibrate'}</label>
                <input className="prf-input" type="number" min="1" max="5" step="0.1" value={rating}
                  placeholder={direct && directSuggested != null ? String(directSuggested) : ''}
                  onChange={(e) => setRating(e.target.value)} style={{ maxWidth: 120 }} aria-label="Final rating" />
                <label className="prf-field-label" style={{ marginTop: 10 }}>Your comments</label>
                <textarea className="prf-textarea" rows={3} value={comments} onChange={(e) => setComments(e.target.value)} aria-label="Approval comments" />
              </> : <>
                <label className="prf-field-label">What should the manager look at again? *</label>
                <textarea className="prf-textarea" rows={3} value={note} onChange={(e) => setNote(e.target.value)} aria-label="Reason for sending back" />
              </>}
            </section>
          )}
        </div>
        <div className="prf-drawer-footer">
          <button className="prf-btn-ghost" onClick={onClose}>Close</button>
          {canApprove && (mode === 'approve'
            ? <button className="prf-btn-primary" onClick={approve} disabled={busy}><CheckCircle size={14} /> {busy ? 'Approving…' : Number(hike) > 0 ? 'Approve & send hike to Finance' : 'Approve appraisal'}</button>
            : <button className="prf-btn-primary" onClick={sendBack} disabled={busy}><Send size={14} /> {busy ? 'Sending…' : 'Send back'}</button>)}
        </div>
      </div>
    </>
  );
}
