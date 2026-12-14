import { useEffect, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import api from '@/services/api/client';

/**
 * Portfolio reports — every live project at once (14 Dec 26).
 * GET /projects/reports/portfolio/:type — status | milestones | hours | risks.
 * Filters: status, project type, date range (milestone due date / timesheet
 * work date). Each report exports to CSV exactly as shown.
 */
const fmtINR = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const fmtD = (d) => (d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—');
const lab = (s) => (s ? String(s).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : '—');

const REPORTS = {
  status: {
    label: 'Portfolio status',
    cols: [
      ['project_code', 'Code'], ['project_name', 'Project'], ['customer_name', 'Customer'], ['manager_name', 'Manager'],
      ['status', 'Status', lab], ['end_date', 'End', fmtD], ['contract_value', 'Contract', fmtINR],
      ['total_cost', 'Cost', fmtINR], ['profit', 'Profit', fmtINR], ['open_tasks', 'Open tasks'],
      ['overdue_milestones', 'Overdue milestones'], ['open_issues', 'Open issues'], ['open_risks', 'Open risks'],
    ],
  },
  milestones: {
    label: 'Milestones',
    dated: 'Due between',
    cols: [
      ['project_code', 'Code'], ['project_name', 'Project'], ['milestone', 'Milestone'], ['due_date', 'Due', fmtD],
      ['status', 'Status', lab], ['amount', 'Amount', fmtINR], ['billing_milestone', 'Billing', v => (v ? 'Yes' : 'No')],
      ['days_overdue', 'Days overdue'],
    ],
  },
  hours: {
    label: 'Hours booked',
    dated: 'Worked between',
    cols: [
      ['project_code', 'Code'], ['project_name', 'Project'], ['hours', 'Hours', v => Number(v || 0).toFixed(1)],
      ['people', 'People'], ['billable_amount', 'Billable', fmtINR],
    ],
  },
  risks: {
    label: 'Risk register',
    cols: [
      ['project_code', 'Code'], ['project_name', 'Project'], ['risk_code', 'Risk'], ['title', 'Title'],
      ['category', 'Category', lab], ['probability', 'Probability', lab], ['impact', 'Impact', lab],
      ['risk_score', 'Score'], ['risk_level', 'Level', lab], ['status', 'Status', lab], ['owner_name', 'Owner'],
    ],
  },
};

const sel = { padding: '7px 10px', fontSize: 13, border: '1px solid var(--color-border)', borderRadius: 6, background: 'var(--color-background)', color: 'var(--color-text-primary)' };

export default function PortfolioReports() {
  const [type, setType] = useState('status');
  const [status, setStatus] = useState('');
  const [ptype, setPtype] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [types, setTypes] = useState([]);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    api.get('/projects/projects/filter-options').then(r => setTypes(r.data?.project_types || [])).catch(() => {});
  }, []);

  useEffect(() => {
    let live = true;
    setLoading(true); setError('');
    const params = {};
    if (status) params.status = status;
    if (ptype) params.project_type = ptype;
    if (REPORTS[type].dated) { if (from) params.from = from; if (to) params.to = to; }
    api.get(`/projects/reports/portfolio/${type}`, { params })
      .then(r => { if (live) setRows(Array.isArray(r.data) ? r.data : []); })
      .catch(e => { if (live) { setRows([]); setError(e?.response?.data?.error || 'Could not load the report.'); } })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [type, status, ptype, from, to, nonce]);

  const def = REPORTS[type];
  const exportCSV = () => {
    const head = def.cols.map(c => c[1]);
    const body = rows.map(r => def.cols.map(([k, , f]) => (f ? f(r[k]) : (r[k] ?? ''))));
    const csv = [head, ...body].map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url; a.download = `portfolio_${type}_${new Date().toISOString().slice(0, 10)}.csv`; a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
        <div style={{ display: 'flex', border: '1px solid var(--color-border)', borderRadius: 6, overflow: 'hidden' }}>
          {Object.entries(REPORTS).map(([k, r]) => (
            <button key={k} onClick={() => setType(k)} style={{ padding: '8px 14px', border: 'none', cursor: 'pointer', fontSize: 12, fontWeight: type === k ? 600 : 400, background: type === k ? 'var(--color-primary)' : 'var(--color-background)', color: type === k ? '#fff' : 'var(--color-text-primary)' }}>{r.label}</button>
          ))}
        </div>
        <select aria-label="Project status" value={status} onChange={e => setStatus(e.target.value)} style={sel}>
          <option value="">All statuses</option>
          {['planning', 'active', 'on_hold', 'completed', 'cancelled'].map(s => <option key={s} value={s}>{lab(s)}</option>)}
        </select>
        <select aria-label="Project type" value={ptype} onChange={e => setPtype(e.target.value)} style={sel}>
          <option value="">All types</option>
          {types.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
        {def.dated && (<>
          <span style={{ fontSize: 12, color: '#6b7280' }}>{def.dated}</span>
          <input type="date" aria-label="From" value={from} onChange={e => setFrom(e.target.value)} style={sel} />
          <input type="date" aria-label="To" value={to} onChange={e => setTo(e.target.value)} style={sel} />
        </>)}
        <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 8 }}>
          <button className="pulse-btn-secondary" onClick={() => setNonce(n => n + 1)}><RefreshCw size={13} /></button>
          <button className="pulse-btn-primary" onClick={exportCSV} disabled={!rows.length}><Download size={13} /> Export CSV</button>
        </span>
      </div>
      {error && <div role="alert" style={{ color: '#b91c1c', fontSize: 13, marginBottom: 10 }}>{error}</div>}
      {loading ? <div style={{ padding: 40, textAlign: 'center', color: '#6b7280' }}>Loading…</div>
        : rows.length === 0 ? <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>No rows for these filters.</div>
        : (
          <div style={{ overflowX: 'auto', border: '1px solid var(--color-border-tertiary)', borderRadius: 10 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
              <thead><tr style={{ background: 'var(--color-background-secondary)' }}>
                {def.cols.map(([k, l]) => <th key={k} style={{ textAlign: 'left', padding: '8px 10px', fontWeight: 600, whiteSpace: 'nowrap' }}>{l}</th>)}
              </tr></thead>
              <tbody>{rows.map((r, i) => (
                <tr key={`${r.id ?? r.project_id}-${i}`} style={{ borderTop: '1px solid var(--color-border-tertiary)' }}>
                  {def.cols.map(([k, , f]) => <td key={k} style={{ padding: '7px 10px', whiteSpace: 'nowrap' }}>{f ? f(r[k]) : (r[k] ?? '—')}</td>)}
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      <div style={{ fontSize: 11.5, color: '#9ca3af', marginTop: 8 }}>{rows.length} row{rows.length === 1 ? '' : 's'} · deleted projects are never counted · cost and profit are the project cost engine's figures</div>
    </div>
  );
}
