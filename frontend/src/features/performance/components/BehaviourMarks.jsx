/**
 * The manager's 50 marks — behaviour and conduct (owner, 2026-11-26:
 * "communication, team coordination, like that … for 50 marks").
 *
 * One 1–5 star rating per parameter (Performance Settings → Manager's
 * behaviour marks); each earns stars / 5 of its marks. With the system marks
 * (ReviewScorecard) they make the total out of 100, and total / 20 is the
 * suggested 1–5 final rating. The same sums run on the server at submit.
 *
 * Editable for the manager; read-only (pass `rows`) on Final Approval.
 */
import { Star } from 'lucide-react';

const WORD = { 1: 'Poor', 2: 'Below average', 3: 'Meets', 4: 'Exceeds', 5: 'Outstanding' };
const r1 = (v) => Math.round(v * 10) / 10;

/** Same sums as the server (performanceScorecard.js behaviourMarks / totalMarks). */
export function behaviourTotal(params, stars) {
  if (!params?.length || params.some((p) => !stars?.[p.key])) return null;
  const got = params.reduce((a, p) => a + r1((stars[p.key] / 5) * p.max), 0);
  const max = params.reduce((a, p) => a + p.max, 0);
  return r1((got / max) * 50);
}
export function appraisalTotal(systemMarks, managerMarks) {
  if (systemMarks != null && managerMarks != null) return r1(systemMarks + managerMarks);
  if (managerMarks != null) return r1(managerMarks * 2);
  if (systemMarks != null) return r1(systemMarks * 2);
  return null;
}
export const ratingFromTotal = (t) => (t == null ? null : Math.max(1, r1(t / 20)));

/**
 * System marks with the manager's marks for parts that have no data (same as
 * the server's withManualMarks). `missing` = no-data parts not marked yet.
 */
export function systemWithManual(card, manual) {
  if (!card?.parts) return { system: null, missing: [] };
  let earned = 0; let max = 0; const missing = [];
  for (const [key, x] of Object.entries(card.parts)) {
    if (!x?.max) continue;
    let e = x.earned;
    if (e == null) {
      const v = manual?.[key];
      if (v === 'na') continue;
      if (!v) { missing.push({ key, label: x.label }); continue; }
      e = r1((v / 5) * x.max);
    }
    earned += e; max += x.max;
  }
  return { system: max > 0 ? r1((earned / max) * 50) : null, missing };
}

export default function BehaviourMarks({ params, stars, onChange, rows, total }) {
  const readOnly = !!rows;
  const list = readOnly ? rows : (params || []);
  const shownTotal = readOnly ? total : behaviourTotal(params, stars);
  return (
    <section className="prf-self-summary" data-testid="behaviour-marks">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <label className="prf-field-label" style={{ margin: 0 }}>B · Manager&apos;s marks — behaviour &amp; conduct{readOnly ? '' : ' *'}</label>
        <span style={{ fontSize: 13 }}>
          <b style={{ fontSize: 16, color: 'var(--color-primary)' }}>{shownTotal ?? '—'}</b> / 50
        </span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
        {list.map((p) => {
          const s = readOnly ? p.stars : stars?.[p.key] || 0;
          const marks = readOnly ? p.marks : s ? r1((s / 5) * p.max) : null;
          return (
            <div key={p.key} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '6px 8px', background: '#faf9ff', border: '1px solid #efeafd', borderRadius: 8 }}>
              <div style={{ flex: '1 1 200px', minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13 }}>{p.label} <span style={{ color: '#6b7280', fontWeight: 400 }}>({p.max})</span></div>
                {p.hint && !readOnly && <div style={{ fontSize: 11, color: '#6b7280' }}>{p.hint}</div>}
              </div>
              <div role="radiogroup" aria-label={p.label} style={{ display: 'flex', gap: 2 }}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <Star key={n} size={20} role="radio" aria-checked={n === s} aria-label={`${p.label} ${n}`}
                    className={`prf-star ${n <= s ? 'prf-star-filled' : ''}`}
                    style={{ cursor: readOnly ? 'default' : 'pointer' }}
                    onClick={readOnly ? undefined : () => onChange({ ...stars, [p.key]: n })} />
                ))}
              </div>
              <div style={{ width: 120, fontSize: 12, textAlign: 'right' }}>
                {s ? <><b>{marks}</b> / {p.max} · {WORD[s]}</> : <span style={{ color: '#9ca3af' }}>Not rated</span>}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** The A + B = total line. */
export function TotalLine({ systemMarks, managerMarks, finalRating }) {
  const total = appraisalTotal(systemMarks, managerMarks);
  const suggested = ratingFromTotal(total);
  return (
    <section className="prf-self-summary" style={{ borderColor: 'var(--color-primary)' }} data-testid="appraisal-total">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13 }}>
          System <b>{systemMarks ?? '—'}</b> / 50 + Manager <b>{managerMarks ?? '—'}</b> / 50
          {systemMarks == null && managerMarks != null ? ' (no system data — manager marks doubled)' : ''}
        </span>
        <span style={{ fontSize: 14 }}>
          Total <b style={{ fontSize: 20, color: 'var(--color-primary)' }}>{total ?? '—'}</b> / 100
          {' '}→ suggested rating <b>{suggested ?? '—'}</b> / 5
          {finalRating != null && suggested != null && Number(finalRating) !== Number(suggested) ? <> · final <b>{Number(finalRating)}</b></> : null}
        </span>
      </div>
    </section>
  );
}
