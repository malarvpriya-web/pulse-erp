/**
 * My Team — the manager's side of a review (2026-11-11).
 *
 * Lists the latest review of everyone who reports to the caller (or names them
 * as manager), with where each one stands. Once the employee has submitted
 * their self-assessment, the manager opens it here, reads it, and submits the
 * manager review (POST /performance/reviews/:id/manager-review). The super admin approves
 * it afterwards.
 *
 * Marks out of 100 (owner, 2026-11-26): A = 50 system marks (goals, tasks,
 * attendance, leave, training — ReviewScorecard), B = 50 manager marks, one
 * 1–5 rating per behaviour parameter (communication, team coordination, …
 * — BehaviourMarks). Total / 20 is the suggested final rating; the manager
 * may change it with a reason. The manager also suggests a hike; the super
 * admin decides it. Used by My Reviews as a tab, and on its own for a manager who
 * has no review of their own.
 */
import { useState } from 'react';
import { X, Users, CheckCircle, Clock } from 'lucide-react';
import api from '@/services/api/client';
import { submitErrorMessage } from '../submitErrorMessage';
import ReviewScorecard from './ReviewScorecard';
import { RecordDialog, rowOpen } from '@/components/pulse-ui';
import BehaviourMarks, { TotalLine, behaviourTotal, appraisalTotal, ratingFromTotal, systemWithManual } from './BehaviourMarks';
import ListFilters, { matchesSearch } from './ListFilters';
import FeedbackSummary from './FeedbackSummary';

const RATING = { 1: 'Poor', 2: 'Below Average', 3: 'Meets Expectations', 4: 'Exceeds Expectations', 5: 'Outstanding' };
const STATUS = {
  self_review_pending: { label: 'Waiting for self-assessment', color: '#7c5cf0', canReview: false },
  pending:             { label: 'Waiting for self-assessment', color: '#7c5cf0', canReview: false },
  draft:               { label: 'Waiting for self-assessment', color: '#7c5cf0', canReview: false },
  self_submitted:      { label: 'Ready for your review',       color: '#d97706', canReview: true },
  manager_submitted:   { label: 'Reviewed — waiting for super admin', color: '#0ea5e9', canReview: true },
  completed:           { label: 'Completed',                   color: '#16a34a', canReview: false },
};
const EMPTY = { stars: {}, manual: {}, final_rating: '', manager_comments: '', promotion_recommendation: false, proposed_designation: '', salary_revision_percentage: '' };
// Filter groups for the team list.
const GROUPS = [
  { value: 'ready', label: 'Ready for your review', test: (r) => r.status === 'self_submitted' },
  { value: 'waiting', label: 'Waiting for self-assessment', test: (r) => ['self_review_pending', 'pending', 'draft'].includes(r.status) },
  { value: 'reviewed', label: 'Reviewed — with super admin', test: (r) => r.status === 'manager_submitted' },
  { value: 'completed', label: 'Completed', test: (r) => r.status === 'completed' },
];

export default function TeamReviews({ team, reload, onToast }) {
  const [open, setOpen] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [card, setCard] = useState(null);
  const [viewRow, setViewRow] = useState(null);
  const [q, setQ] = useState('');
  const [group, setGroup] = useState('');
  const shownTeam = team.filter((r) => matchesSearch(q, r.employee_name, r.designation, r.department, r.cycle_name)
    && (!group || GROUPS.find((g) => g.value === group)?.test(r)));

  const start = (r) => {
    setOpen(r);
    setCard(null);
    // An update starts from the stars given last time.
    const stars = {};
    for (const m of Array.isArray(r.manager_marks) ? r.manager_marks : []) stars[m.key] = m.stars;
    // …and the marks given last time to parts that had no data.
    const manual = {};
    for (const [k, x] of Object.entries(r.scorecard?.parts || {})) if (x?.manual != null) manual[k] = x.manual;
    const prevSuggested = ratingFromTotal(r.total_marks != null ? Number(r.total_marks) : null);
    setForm({
      stars,
      manual,
      // Kept only when it differed from the suggestion (an override).
      final_rating: r.final_rating != null && prevSuggested != null && Number(r.final_rating) !== prevSuggested ? String(Number(r.final_rating)) : '',
      manager_comments: r.manager_comments || '',
      promotion_recommendation: !!r.promotion_recommendation,
      proposed_designation: r.promotion_proposed_designation || '',
      salary_revision_percentage: Number(r.salary_revision_percentage) > 0 ? String(Number(r.salary_revision_percentage)) : '',
    });
  };

  const params = card?.behaviour_params || [];
  const mgrTotal = behaviourTotal(params, form.stars);
  const sys = systemWithManual(card, form.manual);
  const total = appraisalTotal(sys.system, mgrTotal);
  const suggested = ratingFromTotal(total);
  const overridden = form.final_rating !== '' && suggested != null && Number(form.final_rating) !== suggested;

  const submit = async () => {
    const missing = params.find((p) => !form.stars[p.key]);
    if (!card) { onToast('Wait for the system marks to load', 'error'); return; }
    if (sys.missing.length) { onToast(`"${sys.missing[0].label}" has no data — rate it 1 to 5 or mark it Not applicable`, 'error'); return; }
    if (missing) { onToast(`Rate "${missing.label}" from 1 to 5`, 'error'); return; }
    if (form.final_rating !== '' && !(Number(form.final_rating) >= 1 && Number(form.final_rating) <= 5)) { onToast('Final rating must be from 1 to 5', 'error'); return; }
    if (overridden && !form.manager_comments.trim()) { onToast('You changed the suggested rating — say why in your comments', 'error'); return; }
    if (form.promotion_recommendation && !form.proposed_designation.trim()) { onToast('You recommended a promotion — give the proposed designation', 'error'); return; }
    setSaving(true);
    try {
      await api.post(`/performance/reviews/${open.id}/manager-review`, {
        behaviour_stars: form.stars,
        system_manual: form.manual,
        final_rating: overridden ? Math.round(Number(form.final_rating) * 10) / 10 : null,
        manager_comments: form.manager_comments || null,
        promotion_recommendation: form.promotion_recommendation,
        proposed_designation: form.promotion_recommendation ? form.proposed_designation.trim() : null,
        salary_revision_percentage: Number(form.salary_revision_percentage) || 0,
      });
      onToast(`Review of ${open.employee_name} submitted`);
      setOpen(null);
      reload();
    } catch (e) {
      onToast(submitErrorMessage(e, 'Failed to submit the review'), 'error');
    } finally { setSaving(false); }
  };

  if (!team.length) {
    return <p style={{ color: 'var(--color-text-secondary)', fontSize: 13 }}>Nobody reports to you, so there are no team reviews.</p>;
  }

  return (
    <div className="prf-card">
      <h2 className="prf-card-title"><Users size={16} style={{ verticalAlign: -3 }} /> My Team</h2>
      {team.length > 0 && (
        <ListFilters search={q} onSearch={setQ} placeholder="Search team member…" noun="person"
          selects={[{ key: 'group', label: 'Stage', value: group, onChange: setGroup, allLabel: 'All stages', width: 200,
            options: GROUPS.map(({ value, label }) => ({ value, label: `${label} (${team.filter(GROUPS.find((g) => g.value === value).test).length})` })) }]}
          shown={shownTeam.length} total={team.length} onClear={() => { setQ(''); setGroup(''); }} />
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {shownTeam.length === 0 && <p style={{ color: 'var(--color-text-secondary)', fontSize: 13 }}>Nobody matches these filters.</p>}
        {shownTeam.map(r => {
          const st = STATUS[r.status] || { label: r.status, color: '#6b7280' };
          return (
            <div key={r.id} {...rowOpen(() => (st.canReview ? start(r) : setViewRow(r)), undefined, 'prf-team-row')}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>{r.employee_name}</div>
                <div style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
                  {[r.designation, r.cycle_name || r.review_period].filter(Boolean).join(' · ')}
                </div>
              </div>
              <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', minWidth: 120 }}>
                Self: {r.self_rating ? `${Number(r.self_rating)} / 5` : '—'}
                {r.total_marks != null ? ` · ${Number(r.total_marks)} / 100` : ''}
                {r.final_rating ? ` · Final: ${Number(r.final_rating)} / 5` : ''}
              </div>
              <span className="prf-team-chip" style={{ color: st.color, borderColor: st.color }}>
                {r.status === 'completed' ? <CheckCircle size={12} /> : <Clock size={12} />}
                {r.returned_at && r.status === 'self_submitted' ? ' Sent back by super admin' : ` ${st.label}`}
              </span>
              {st.canReview && (
                <button className="prf-btn-primary" onClick={() => start(r)}>
                  {r.status === 'manager_submitted' ? 'Update review' : 'Review'}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {viewRow && (
        <RecordDialog title={viewRow.employee_name} subtitle={[viewRow.designation, viewRow.cycle_name || viewRow.review_period].filter(Boolean).join(' · ')}
          width={720} onClose={() => setViewRow(null)}
          fields={[
            ['Status', (STATUS[viewRow.status] || { label: viewRow.status }).label],
            ['Self rating', viewRow.self_rating ? `${Number(viewRow.self_rating)} / 5` : null],
            ['Total marks', viewRow.total_marks != null ? `${Number(viewRow.total_marks)} / 100` : null],
            ['Final rating', viewRow.final_rating ? `${Number(viewRow.final_rating)} / 5` : null],
            ['Manager comments', viewRow.manager_comments],
          ]}>
          <ReviewScorecard reviewId={viewRow.id} saved={viewRow.scorecard?.parts ? viewRow.scorecard : null} />
        </RecordDialog>
      )}
      {open && (
        <div className="prf-overlay" onClick={() => setOpen(null)}>
          <div className="prf-mgr-modal" onClick={e => e.stopPropagation()} role="dialog" aria-label={`Review ${open.employee_name}`}>
            <div className="prf-mgr-modal-hd">
              <div>
                <h3 style={{ color: '#fff' }}>Manager Review</h3>
                <p className="prf-drawer-sub">{open.employee_name} · {open.cycle_name || open.review_period}</p>
              </div>
              <button className="prf-drawer-close" onClick={() => setOpen(null)} aria-label="Close"><X size={20} /></button>
            </div>
            <div className="prf-mgr-modal-body">
              <section className="prf-self-summary">
                <label className="prf-field-label">Their self-assessment</label>
                <p><b>Self rating:</b> {open.self_rating ? `${Number(open.self_rating)} / 5 — ${RATING[Math.round(open.self_rating)]}` : 'Not given'}</p>
                {open.achievements && <p><b>Highlights:</b> {open.achievements}</p>}
                {open.challenges && <p><b>Challenges:</b> {open.challenges}</p>}
                {open.learnings && <p><b>Learnings:</b> {open.learnings}</p>}
                {open.next_goals && <p><b>Next period:</b> {open.next_goals}</p>}
              </section>
              {open.returned_at && open.return_note && (
                <section className="prf-self-summary" style={{ borderColor: '#f59e0b', background: '#fffbeb' }}>
                  <label className="prf-field-label">Sent back by the super admin</label>
                  <p>{open.return_note}</p>
                </section>
              )}
              <FeedbackSummary employeeId={open.employee_id} reviewId={open.id} />
              <ReviewScorecard reviewId={open.id} onLoaded={setCard} manual={form.manual} onManual={(manual) => setForm((f) => ({ ...f, manual }))} />
              <BehaviourMarks params={params} stars={form.stars} onChange={(stars) => setForm((f) => ({ ...f, stars }))} />
              <TotalLine systemMarks={sys.system} managerMarks={mgrTotal} finalRating={overridden ? Number(form.final_rating) : null} />
              <section>
                <label className="prf-field-label">Final rating <span style={{ fontWeight: 400, color: '#6b7280' }}>(blank = the suggested {suggested ?? '—'} / 5; change it only with a reason in your comments)</span></label>
                <input className="prf-input" type="number" min="1" max="5" step="0.1" style={{ maxWidth: 140 }} aria-label="Final rating"
                  placeholder={suggested != null ? String(suggested) : ''} value={form.final_rating}
                  onChange={e => setForm(f => ({ ...f, final_rating: e.target.value }))} />
              </section>
              <section>
                <label className="prf-field-label">Your comments</label>
                <textarea className="prf-textarea" rows={4} aria-label="Manager comments"
                  placeholder="Strengths you saw, what to improve, support they need…"
                  value={form.manager_comments} onChange={e => setForm(f => ({ ...f, manager_comments: e.target.value }))} />
              </section>
              <div className="prf-mgr-row">
                <section>
                  <label className="prf-field-label">Suggested hike (%) <span style={{ fontWeight: 400, color: '#6b7280' }}>(the super admin decides)</span></label>
                  <input className="prf-input" type="number" min="0" max="100" value={form.salary_revision_percentage}
                    onChange={e => setForm(f => ({ ...f, salary_revision_percentage: e.target.value }))} />
                </section>
                <section style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 22 }}>
                  <input type="checkbox" id="team-promo" checked={form.promotion_recommendation}
                    onChange={e => setForm(f => ({ ...f, promotion_recommendation: e.target.checked }))} />
                  <label htmlFor="team-promo" className="prf-field-label" style={{ cursor: 'pointer' }}>Recommend for promotion</label>
                </section>
              </div>
              {form.promotion_recommendation && (
                <section>
                  <label className="prf-field-label" htmlFor="team-promo-des">Proposed designation * <span style={{ fontWeight: 400, color: '#6b7280' }}>(now: {open.designation || '—'} — goes to HR in Promotion Planning)</span></label>
                  <input id="team-promo-des" className="prf-input" value={form.proposed_designation} placeholder="e.g. Senior Engineer"
                    onChange={e => setForm(f => ({ ...f, proposed_designation: e.target.value }))} />
                  {open.promotion_status === 'approved' && <p style={{ fontSize: 12, color: '#16a34a', margin: '4px 0 0' }}>HR has already approved this promotion.</p>}
                </section>
              )}
            </div>
            <div className="prf-drawer-footer">
              <button className="prf-btn-ghost" onClick={() => setOpen(null)}>Cancel</button>
              <button className="prf-btn-primary" onClick={submit} disabled={saving}>
                {saving ? 'Submitting…' : 'Submit review'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
