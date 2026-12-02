/**
 * System marks for a review — 50 of the 100 (owner, 2026-11-26): goals, task
 * completion, attendance & punctuality, leave and training, each from live
 * data for the review period. The other 50 are the manager's behaviour marks
 * (BehaviourMarks). See backend/src/shared/performanceScorecard.js.
 *
 * A part with NO DATA (no goals set, no project tasks, no training) is the
 * manager's to mark: 1–5 stars or "Not applicable" (`manual` / `onManual`).
 * Read-only views pass `saved` — the scorecard stored with the manager review,
 * including those manual marks — instead of reading the live one.
 *
 * Shown to the employee (My Reviews), the manager (My Team review) and the
 * super admin (Final Approval).
 */
import { useEffect, useState } from 'react';
import { Star } from 'lucide-react';
import api from '@/services/api/client';
import { systemWithManual } from './BehaviourMarks';

const PARTS = ['goals', 'tasks', 'attendance', 'leave', 'training'];

function detail(part, c) {
  if (part === 'goals') return c.goals?.goals ? `${c.goals.pct}% weighted progress · ${c.goals.achieved}/${c.goals.goals} achieved` : 'No goals set for this period';
  if (part === 'tasks') return c.tasks?.tasks ? `${c.tasks.done}/${c.tasks.tasks} done (${c.tasks.pct}%) · ${c.tasks.on_time} on time${c.tasks.overdue ? ` · ${c.tasks.overdue} overdue` : ''}` : 'No project tasks due in this period';
  if (part === 'training') return c.training?.enrolled ? `${c.training.completed}/${c.training.enrolled} programmes completed` : 'No training in this period';
  const a = c.attendance || {};
  if (part === 'attendance') return a.punctuality_pct != null ? `On time ${a.punctuality_pct}% of ${a.present_days} days present · late ${a.late_upto_15 + a.late_15_30 + a.late_over_30}` : 'No attendance recorded in this period';
  return c.marks?.leave != null ? `${a.days_off} days off (${a.leave_days} leave + ${Number(a.days_off) - Number(a.leave_days)} absent)` : 'No attendance recorded in this period';
}

const valid = (d) => d && typeof d === 'object' && d.parts && d.goals && d.tasks && d.attendance;

export default function ReviewScorecard({ reviewId, onLoaded, compact = false, saved = null, manual = null, onManual = null }) {
  const [c, setC] = useState(valid(saved) ? saved : null);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (valid(saved)) { setC(saved); onLoaded?.(saved); return undefined; }
    let alive = true;
    setC(null); setErr('');
    api.get(`/performance/reviews/${reviewId}/scorecard`)
      .then((r) => {
        if (!alive) return;
        // Anything that is not a scorecard (an error page, an old server) is
        // shown as "could not be loaded", never rendered half-way.
        const d = r?.data;
        if (!valid(d)) { setErr('The system marks could not be loaded'); return; }
        setC(d); onLoaded?.(d);
      })
      .catch(() => alive && setErr('The system marks could not be loaded'));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewId, saved]);

  if (err) return <section className="prf-self-summary"><label className="prf-field-label">System marks</label><p>{err}</p></section>;
  if (!c) return <section className="prf-self-summary"><label className="prf-field-label">System marks</label><p style={{ color: '#9ca3af' }}>Loading…</p></section>;

  const editable = typeof onManual === 'function';
  const parts = PARTS.filter((p) => c.parts[p]?.max > 0);
  const { system, missing } = editable ? systemWithManual(c, manual) : { system: c.system_marks, missing: [] };
  return (
    <section className="prf-self-summary" data-testid="review-scorecard">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <label className="prf-field-label" style={{ margin: 0 }}>A · System marks ({c.from} to {c.to})</label>
        <span style={{ fontSize: 13 }}>
          <b style={{ fontSize: 16, color: 'var(--color-primary)' }}>{system ?? '—'}</b> / {c.system_total || 50}
        </span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr 1fr' : 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8, marginTop: 8 }}>
        {parts.map((p) => {
          const x = c.parts[p];
          const noData = editable ? x.earned == null : x.manual != null;
          const m = editable ? manual?.[p] : x.manual;
          const earned = editable && x.earned == null ? (m && m !== 'na' ? Math.round((m / 5) * x.max * 10) / 10 : null) : x.earned;
          const share = earned == null ? null : earned / x.max;
          return (
            <div key={p} style={{ background: noData ? '#fffbeb' : '#faf9ff', border: `1px solid ${noData ? '#fde68a' : '#efeafd'}`, borderRadius: 8, padding: '8px 10px' }}>
              <div style={{ fontSize: 12, color: '#6b7280' }}>{x.label}</div>
              <div style={{ fontSize: 18, fontWeight: 800, color: share == null ? '#9ca3af' : share >= 0.75 ? '#16a34a' : share >= 0.5 ? '#1f2937' : '#dc2626' }}>
                {m === 'na' ? 'Not applicable' : earned != null ? <>{earned} <span style={{ fontSize: 12, fontWeight: 600, color: '#6b7280' }}>/ {x.max}</span></> : 'No data'}
              </div>
              <div style={{ fontSize: 11, color: '#6b7280' }}>
                {detail(p, c)}{noData && !editable && m !== 'na' ? ' — marked by the manager' : ''}
              </div>
              {editable && x.earned == null && (
                <div style={{ marginTop: 6 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: '#92400e' }}>No data — your marks *</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                    <span role="radiogroup" aria-label={`${x.label} (no data)`} style={{ display: 'inline-flex', gap: 2 }}>
                      {[1, 2, 3, 4, 5].map((n) => (
                        <Star key={n} size={18} role="radio" aria-checked={n === m} aria-label={`${x.label} ${n}`}
                          className={`prf-star ${m !== 'na' && n <= (m || 0) ? 'prf-star-filled' : ''}`} style={{ cursor: 'pointer' }}
                          onClick={() => onManual({ ...manual, [p]: n })} />
                      ))}
                    </span>
                    <button type="button" onClick={() => onManual({ ...manual, [p]: 'na' })}
                      style={{ fontSize: 11, padding: '2px 8px', borderRadius: 6, cursor: 'pointer',
                        border: `1px solid ${m === 'na' ? 'var(--color-primary)' : '#e5e7eb'}`, background: m === 'na' ? '#f5f3ff' : '#fff',
                        color: m === 'na' ? 'var(--color-primary)' : '#374151' }}>
                      Not applicable
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {editable && missing.length > 0 && (
        <p style={{ fontSize: 12, color: '#92400e', margin: '6px 0 0' }}>
          Mark {missing.map((x) => x.label).join(', ')}: rate it from what you saw, or choose Not applicable if it is not part of this job.
        </p>
      )}
      {!compact && (
        <p style={{ fontSize: 11, color: '#9ca3af', margin: '6px 0 0' }}>
          Goals, tasks and training earn their % of the marks; attendance and leave use the rating tables in Attendance → Configuration → Settings.
          {' '}A part with no data is marked by the manager; a part marked Not applicable is left out and the rest scaled to 50.
        </p>
      )}
    </section>
  );
}
