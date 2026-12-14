import { useEffect, useMemo, useState } from 'react';
import { PiggyBank } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell } from '@/components/pulse-ui';
import { fmtFull } from '../financeUtils';

/**
 * My Department Budget — a department head's own budget, read-only
 * (Finance review, 2 Dec 26; owner decision).
 *
 * GET /budgets/my-department returns only the approved budgets of the
 * departments the caller heads (HR → Department Heads), with the same figures
 * as Finance → Budgets: spent (the posted ledger, tagged to the department),
 * committed (open purchase orders) and what is left. Nothing here can change a
 * budget — Finance prepares it and the super admin approves it.
 */
const pad = (n) => String(n).padStart(2, '0');
const fyNow = () => { const d = new Date(); const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1; return `${y}-${y + 1}`; };
const fyOptions = () => { const y = Number(fyNow().slice(0, 4)); return [y - 1, y, y + 1].map(s => `${s}-${s + 1}`); };
const monthLabel = (m) => { const [y, mm] = String(m).split('-').map(Number); return new Date(y, mm - 1, 1).toLocaleDateString('en-GB', { month: 'short' }) + ` ${pad(y % 100)}`; };
const QUARTER_MONTHS = { Q1: '(Apr–Jun)', Q2: '(Jul–Sep)', Q3: '(Oct–Dec)', Q4: '(Jan–Mar)' };
const HEALTH = {
  ok:      { label: 'Within budget', color: '#15803d', bg: '#dcfce7' },
  warning: { label: 'Near the limit', color: '#a16207', bg: '#fef9c3' },
  over:    { label: 'Over budget', color: '#b91c1c', bg: '#fee2e2' },
  none:    { label: 'No amount set', color: '#6b7280', bg: '#f3f4f6' },
};

export default function MyDepartmentBudget() {
  const [fy, setFy] = useState(fyNow());
  // Super admin only: which department to view, exactly as its head sees it.
  const [dept, setDept] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setData(null); setError('');
    api.get('/budgets/my-department', { params: { financial_year: fy, ...(dept ? { department: dept } : {}) } })
      .then(r => { if (live) setData(r.data); })
      .catch(e => { if (live) setError(e.response?.data?.error || 'Could not load your department budget.'); });
    return () => { live = false; };
  }, [fy, dept]);

  const budgets = useMemo(() => data?.budgets || [], [data]);
  const card = { background: '#fff', border: '1px solid #e9e4ff', borderRadius: 12, padding: 18 };
  const th = { textAlign: 'left', padding: '8px 10px', fontSize: 12, color: '#6b7280', borderBottom: '1px solid #eef0f3' };
  const td = { padding: '8px 10px', fontSize: 13, borderBottom: '1px solid #f3f4f6' };
  const tdR = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' };

  return (
    <PageShell dock={
      <PageHero
        icon={PiggyBank}
        eyebrow="My department"
        title="Department Budget"
        subtitle="Your department's approved budget for the year: what is spent, what is ordered and what is left. Read-only."
        actions={<>
          {data?.can_pick && (
            <select value={data.selected || ''} onChange={e => setDept(e.target.value)} aria-label="Department" className="plh-cta plh-cta--ghost">
              {(data.all_departments || []).map(d => <option key={d} value={d}>{d}</option>)}
            </select>
          )}
          <select value={fy} onChange={e => setFy(e.target.value)} aria-label="Financial year" className="plh-cta plh-cta--ghost">
            {fyOptions().map(o => <option key={o} value={o}>FY {o}</option>)}
          </select>
        </>}
      />
    }>
      {data?.can_pick && (
        <div style={{ ...card, marginBottom: 12, fontSize: 13, color: '#4b5563' }}>
          You are seeing this page as the head of <strong>{data.selected || '—'}</strong> sees it
          {data.head ? <> (head: <strong>{data.head}</strong>)</> : ' (no head assigned yet in HR → Department Heads)'}. Pick another department above.
        </div>
      )}
      {error && <div style={{ ...card, color: '#b91c1c' }}>{error}</div>}
      {!error && !data && <div style={{ ...card, color: '#6b7280' }}>Loading…</div>}
      {data && data.message && <div style={{ ...card, color: '#6b7280' }}>{data.message}</div>}
      {data && !data.message && budgets.length === 0 && (
        <div style={{ ...card, color: '#6b7280' }}>
          {data.departments.join(', ')} has no approved budget for FY {data.financial_year}. Finance prepares the budget and the super admin approves it.
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {budgets.map(b => {
          const h = HEALTH[b.health] || HEALTH.none;
          const usedPct = Math.min(100, Math.max(0, Number(b.used_pct) || 0));
          return (
            <div key={b.id} style={card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 8 }}>
                <h3 style={{ margin: 0, fontSize: 16, color: '#1e1b4b' }}>{b.department} — {b.name || `FY ${b.financial_year}`}</h3>
                <span style={{ fontSize: 12, fontWeight: 600, padding: '2px 10px', borderRadius: 999, color: h.color, background: h.bg }}>{h.label}</span>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, margin: '14px 0' }}>
                {[
                  ['Budget for the year', b.total_amount],
                  ...(b.carried_in > 0 ? [['Carried forward from last year', b.carried_in]] : []),
                  ['Spent so far', b.actual],
                  ['Ordered, not yet billed', b.committed],
                  ['Left to spend', b.available],
                  ['Year-end at this pace', b.forecast?.year_end],
                ].map(([l, v]) => (
                  <div key={l}>
                    <div style={{ fontSize: 12, color: '#6b7280' }}>{l}</div>
                    <div style={{ fontSize: 18, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: l === 'Left to spend' && v < 0 ? '#b91c1c' : '#111827' }}>{fmtFull(v || 0)}</div>
                  </div>
                ))}
              </div>

              <div aria-label={`${usedPct}% of the budget used`} style={{ height: 8, borderRadius: 999, background: '#f3f4f6', overflow: 'hidden' }}>
                <div style={{ width: `${usedPct}%`, height: '100%', background: h.color }} />
              </div>
              <div style={{ fontSize: 12, color: '#6b7280', marginTop: 4 }}>{b.used_pct == null ? '—' : `${b.used_pct}%`} used (spent + ordered)</div>

              {/* Last year against this year (3 Dec 26). */}
              {b.last_year && (
                <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', marginTop: 14, fontSize: 13, color: '#374151' }}>
                  <div><span style={{ color: '#6b7280' }}>Last year (FY {b.last_year.financial_year}):</span>{' '}
                    {b.last_year.budget == null ? 'no approved budget' : <>given <strong>{fmtFull(b.last_year.budget)}</strong>, spent <strong>{fmtFull(b.last_year.spent || 0)}</strong>
                      {b.last_year.budget > 0 && <> ({Math.round((b.last_year.spent || 0) / b.last_year.budget * 100)}% used)</>}</>}
                  </div>
                  {b.last_year.budget != null && (
                    <div><span style={{ color: '#6b7280' }}>This year so far:</span> spent <strong>{fmtFull(b.actual || 0)}</strong>
                      {b.last_year.spent ? <> — {b.actual >= b.last_year.spent ? 'already more than' : Math.round((b.actual || 0) / b.last_year.spent * 100) + '% of'} last year's spend</> : null}
                    </div>
                  )}
                </div>
              )}

              {/* Quarterly limits (3 Dec 26). */}
              {b.quarters?.length === 4 && (
                <div style={{ overflowX: 'auto', marginTop: 14 }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead><tr><th style={th}>Quarter</th><th style={{ ...th, textAlign: 'right' }}>Limit</th><th style={{ ...th, textAlign: 'right' }}>Spent</th><th style={{ ...th, textAlign: 'right' }}>Left</th><th style={th}></th></tr></thead>
                    <tbody>
                      {b.quarters.map(q => (
                        <tr key={q.quarter} style={q.current ? { background: '#f5f3ff' } : undefined}>
                          <td style={td}>{q.quarter} {QUARTER_MONTHS[q.quarter]}{q.current ? ' · now' : ''}</td>
                          <td style={tdR}>{fmtFull(q.budget)}</td><td style={tdR}>{fmtFull(q.actual)}</td>
                          <td style={{ ...tdR, color: q.left < 0 ? '#b91c1c' : undefined }}>{fmtFull(q.left)}</td>
                          <td style={td}>{q.over && <span style={{ fontSize: 12, fontWeight: 600, color: '#b91c1c' }}>Over the quarter's limit</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {b.lines?.length > 0 && (
                <div style={{ overflowX: 'auto', marginTop: 14 }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead><tr><th style={th}>Expense head</th><th style={{ ...th, textAlign: 'right' }}>Budget</th><th style={{ ...th, textAlign: 'right' }}>Spent</th><th style={{ ...th, textAlign: 'right' }}>Left</th></tr></thead>
                    <tbody>
                      {b.lines.map(l => (
                        <tr key={l.id}><td style={td}>{l.account_name || l.description || '—'}</td><td style={tdR}>{fmtFull(l.budget_amount)}</td><td style={tdR}>{fmtFull(l.actual)}</td><td style={tdR}>{fmtFull(l.variance)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {b.monthly?.some(m => m.actual) && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 14 }}>
                  {b.monthly.map(m => (
                    <div key={m.month} style={{ fontSize: 11, color: '#6b7280', border: '1px solid #eef0f3', borderRadius: 6, padding: '4px 8px' }}>
                      {monthLabel(m.month)}: <strong style={{ color: '#111827' }}>{fmtFull(m.actual)}</strong>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </PageShell>
  );
}
