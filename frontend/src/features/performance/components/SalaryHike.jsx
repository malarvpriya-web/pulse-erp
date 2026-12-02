/**
 * Salary history + the super admin's hike decision on Final Approval (owner,
 * 2026-11-26: "superadmin or management review and add the percentage of hike
 * … by reviewing all the past years' salary and hiked percentage and amount,
 * then it will be shared to the finance team").
 *
 * GET /performance/reviews/:id/salary-history — every salary revision (annual
 * CTC and the change from the one before), past appraisal hikes (% and
 * amount), the current CTC, the manager's suggestion and the increment band
 * for the rating. The hike % and date entered here go with the approval and
 * become an approved increment that Finance pushes to payroll.
 */
import { useEffect, useState } from 'react';
import api from '@/services/api/client';

const inr = (v) => (v == null ? '—' : `₹${Math.round(Number(v)).toLocaleString('en-IN')}`);
const pct = (v) => (v == null ? '—' : `${Number(v)}%`);
const fmtDate = (d) => {
  if (!d) return '—';
  const x = new Date(`${String(d).slice(0, 10)}T00:00:00`);
  return Number.isNaN(x.getTime()) ? d : x.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
};
const STATUS = { approved: 'Approved', processed: 'Pushed', rejected: 'Not given', submitted: 'Proposed', draft: 'Draft' };

const th = { padding: '6px 8px', fontWeight: 600, color: '#6b7280', textAlign: 'left', whiteSpace: 'nowrap', fontSize: 12 };
const td = { padding: '6px 8px', borderTop: '1px solid #f3f4f6', fontSize: 12, whiteSpace: 'nowrap' };

export default function SalaryHike({ reviewId, editable, hike, onHike, hikeFrom, onHikeFrom }) {
  const [h, setH] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let alive = true;
    setH(null); setErr('');
    api.get(`/performance/reviews/${reviewId}/salary-history`)
      .then((r) => { if (alive) { if (r?.data && Array.isArray(r.data.revisions)) setH(r.data); else setErr('The salary history could not be loaded'); } })
      .catch((e) => alive && setErr(e?.response?.data?.error || 'The salary history could not be loaded'));
    return () => { alive = false; };
  }, [reviewId]);

  const cur = h?.current_annual_ctc ?? null;
  const p = hike === '' ? null : Number(hike);
  const amount = cur != null && p != null && Number.isFinite(p) ? Math.round(cur * p / 100) : null;

  return (
    <section className="prf-self-summary" data-testid="salary-hike" style={{ borderColor: editable ? '#d97706' : undefined }}>
      <label className="prf-field-label">4 · Salary hike {editable ? '*' : ''}</label>
      {err && <p>{err}</p>}
      {!h && !err && <p style={{ color: '#9ca3af' }}>Loading salary history…</p>}
      {h && <>
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13, margin: '4px 0 8px' }}>
          <span>Current CTC: <b>{inr(cur)}</b> a year{cur != null ? ` (${inr(cur / 12)} a month)` : ''}</span>
          {h.employee?.joining_date && <span>Joined {fmtDate(h.employee.joining_date)}</span>}
          <span>Manager suggests: <b>{pct(h.manager_suggested_pct)}</b></span>
          {h.band && <span>Band for rating {h.rating}: <b>{h.band.min}–{h.band.max}%</b> (usual {h.band.default}%)</span>}
          {h.average_past_hike_pct != null && <span>Average past hike: <b>{h.average_past_hike_pct}%</b></span>}
        </div>
        {cur == null && h.current_reason && <p style={{ fontSize: 12, color: '#b45309' }}>The current CTC could not be worked out: {h.current_reason}</p>}

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>{['Salary from', 'Basic / month', 'Annual CTC', 'Change', 'Change %'].map((x) => <th key={x} style={th}>{x}</th>)}</tr></thead>
            <tbody>
              {h.revisions.length === 0 ? (
                <tr><td colSpan={5} style={{ ...td, color: '#9ca3af' }}>No salary on record</td></tr>
              ) : h.revisions.map((r, i) => (
                <tr key={`${r.effective_from}-${i}`}>
                  <td style={td}>{fmtDate(r.effective_from)}{i === 0 ? ' (first)' : ''}</td>
                  <td style={td}>{inr(r.basic_monthly)}</td>
                  <td style={td}>{inr(r.annual_ctc)}</td>
                  <td style={td}>{r.change_amount == null ? '—' : `${r.change_amount >= 0 ? '+' : ''}${inr(r.change_amount)}${r.change_on === 'basic_monthly' ? ' Basic / month' : ' / year'}`}</td>
                  <td style={td}>{pct(r.change_pct)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {h.increments.filter((i) => !i.this_review).length > 0 && (
          <div style={{ overflowX: 'auto', marginTop: 8 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>{['Past hike', 'Cycle', 'Hike %', 'Amount / year', 'Status'].map((x) => <th key={x} style={th}>{x}</th>)}</tr></thead>
              <tbody>
                {h.increments.filter((i) => !i.this_review).map((i) => (
                  <tr key={i.id}>
                    <td style={td}>{fmtDate(i.effective_date)}</td>
                    <td style={td}>{i.cycle || '—'}</td>
                    <td style={td}>{pct(i.pct)}</td>
                    <td style={td}>{i.amount == null ? '—' : inr(i.amount)}</td>
                    <td style={td}>{i.pushed_to_payroll ? 'Pushed to payroll' : STATUS[i.status] || i.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </>}

      {editable && (
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', marginTop: 10 }}>
          <div>
            <label className="prf-field-label">Hike % * <span style={{ fontWeight: 400, color: '#6b7280' }}>(0 = no hike)</span></label>
            <input className="prf-input" type="number" min="0" max="100" step="0.01" value={hike} style={{ maxWidth: 120 }}
              onChange={(e) => onHike(e.target.value)} aria-label="Hike percent" />
          </div>
          <div>
            <label className="prf-field-label">From</label>
            <input className="prf-input" type="date" value={hikeFrom} onChange={(e) => onHikeFrom(e.target.value)}
              disabled={!(p > 0)} aria-label="Hike from" />
          </div>
          <div style={{ fontSize: 13, paddingBottom: 8 }}>
            {p > 0 && cur != null ? <>+{inr(amount)} a year → new CTC <b>{inr(cur + amount)}</b> ({inr((cur + amount) / 12)} a month)</>
              : p > 0 ? 'New CTC will be worked out by Finance' : p === 0 ? 'No hike this year' : ''}
          </div>
        </div>
      )}
      {editable && p > 0 && (
        <p style={{ fontSize: 11, color: '#6b7280', margin: '6px 0 0' }}>
          On approval the salary proposal is prepared automatically and Finance is notified to approve it in Payroll → Salary Structure.
          The salary itself changes only when Finance approves it.
        </p>
      )}
    </section>
  );
}
