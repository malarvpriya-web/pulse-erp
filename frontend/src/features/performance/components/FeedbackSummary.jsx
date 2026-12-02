/**
 * 360° feedback for one appraisal (2026-11-26).
 *
 * Feedback was collected in 360° Feedback but shown nowhere in the review, so
 * the manager and the super admin rated without it. This panel reads
 * GET /performance/feedback/aggregate/:employeeId?review_id= — the feedback of
 * the review's cycle (plus requests without a cycle given during it): how many
 * were asked / given, the average score, by relationship, and the comments once
 * at least 3 have been given (so a single giver cannot be identified).
 * Only HR and the employee's manager can read it.
 */
import { useEffect, useState } from 'react';
import { MessageSquare } from 'lucide-react';
import api from '@/services/api/client';
import { humanize } from './ListFilters';

export default function FeedbackSummary({ employeeId, reviewId, label = '360° feedback' }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!employeeId) return;
    let alive = true;
    api.get(`/performance/feedback/aggregate/${employeeId}`, { params: reviewId ? { review_id: reviewId } : {} })
      .then((r) => { if (alive) setD(r.data || null); })
      .catch((e) => { if (alive) setErr(e?.response?.status === 403 ? '' : 'The 360° feedback could not be loaded'); });
    return () => { alive = false; };
  }, [employeeId, reviewId]);

  if (err) return <section className="prf-self-summary"><label className="prf-field-label">{label}</label><p>{err}</p></section>;
  if (!d) return null;
  const asked = Number(d.total_requested || 0);
  const given = Number(d.total_submitted || 0);
  return (
    <section className="prf-self-summary" data-testid="feedback-summary">
      <label className="prf-field-label"><MessageSquare size={13} style={{ verticalAlign: -2 }} /> {label}</label>
      {asked === 0 ? (
        <p>No 360° feedback was requested for this cycle.</p>
      ) : (
        <>
          <p style={{ margin: '4px 0' }}>
            <b>{given}</b> of {asked} given
            {d.avg_score != null && <> · average <b>{Number(d.avg_score)} / 5</b></>}
          </p>
          {Array.isArray(d.by_relationship) && d.by_relationship.length > 0 && (
            <p style={{ margin: '4px 0', fontSize: 12, color: '#6b7280' }}>
              {d.by_relationship.map((x) => `${humanize(x.relationship)}: ${Number(x.avg_score)} (${x.count})`).join(' · ')}
            </p>
          )}
          {d.anonymity_threshold_met ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
              {(d.feedback_comments || []).map((c, i) => (
                <div key={i} style={{ fontSize: 12, borderLeft: '3px solid #e9e4ff', paddingLeft: 8 }}>
                  <b>{c.reviewer || 'Anonymous'}</b> ({humanize(c.relationship)}{c.overall_score != null ? `, ${Number(c.overall_score)}/5` : ''})
                  {c.feedback_text && <div>{c.feedback_text}</div>}
                  {c.strengths && <div><i>Strengths:</i> {c.strengths}</div>}
                  {c.improvements && <div><i>To improve:</i> {c.improvements}</div>}
                </div>
              ))}
            </div>
          ) : given > 0 ? (
            <p style={{ fontSize: 12, color: '#6b7280', margin: '4px 0 0' }}>Comments are shown once at least 3 people have given feedback, so no one can be identified.</p>
          ) : null}
        </>
      )}
    </section>
  );
}
