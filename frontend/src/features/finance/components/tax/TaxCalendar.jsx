// Tax & Compliance → Calendar (1 Dec 26). One list of every statutory due
// date for the FY — GSTR-1 / GSTR-3B per period with its filing status, TDS
// deposits still open, the quarterly TDS returns and GSTR-9 — using the due
// days set in Finance → Settings → Tax & Compliance.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { RefreshCw, AlertCircle } from 'lucide-react';
import api from '@/services/api/client';
import FYSelector from '@/components/core/FYSelector';
import { inr, fmtDate, useTaxFY, SubTabs, Kpi, Card, Badge, Note } from './taxUi';

const STATUS = { overdue: ['danger', 'Overdue'], due_today: ['danger', 'Due today'], upcoming: ['muted', 'Upcoming'], filed: ['success', 'Filed'], check: ['warning', 'Confirm filed'] };
const KIND = { gstr1: 'GST', gstr3b: 'GST', gstr9: 'GST', tds_deposit: 'TDS', tds_return: 'TDS' };
const TAB_FOR = { gstr1: 'gst', gstr3b: 'gst', gstr9: 'gst', tds_deposit: 'tds', tds_return: 'tds' };

export default function TaxCalendar() {
  const fy = useTaxFY();
  const [, setSp] = useSearchParams();
  const navigate = useNavigate();
  const [items, setItems] = useState([]);
  const [freq, setFreq] = useState('Monthly');
  const [err, setErr] = useState('');
  const [type, setType] = useState('');
  const [status, setStatus] = useState('open');
  const load = useCallback(async () => {
    setErr('');
    const [g, t] = await Promise.allSettled([
      api.get('/gst/calendar', { params: { financial_year: fy.start } }),
      api.get('/tds/compliance-calendar'),
    ]);
    const gst = g.status === 'fulfilled' ? g.value.data?.items || [] : [];
    if (g.status === 'fulfilled') setFreq(g.value.data?.frequency || 'Monthly');
    const tds = t.status === 'fulfilled' && Array.isArray(t.value.data) ? t.value.data : [];
    if (g.status === 'rejected' || t.status === 'rejected') setErr('Part of the calendar could not be loaded.');
    const fyFrom = `${fy.start}-04-01`, fyTo = `${fy.start + 2}-01-01`;
    // Pulse does not record TDS-return filing (26Q/138 are filed from the RPU),
    // so a past return date reads "confirm filed" rather than overdue.
    const tdsItems = tds.filter(x => x.kind !== 'tds_return' || (x.due_date >= fyFrom && x.due_date < fyTo))
      .map(x => (x.kind === 'tds_return' && x.status !== 'upcoming' ? { ...x, status: 'check' } : x));
    setItems([...gst, ...tdsItems].sort((a, b) => a.due_date.localeCompare(b.due_date)));
  }, [fy.start]);
  useEffect(() => { load(); }, [load]);

  const list = useMemo(() => items.filter(i => (!type || KIND[i.kind] === type)
    && (status === 'all' || (status === 'open' ? i.status !== 'filed' : i.status === status))), [items, type, status]);
  const overdue = items.filter(i => i.status === 'overdue' || i.status === 'due_today');
  const soon = items.filter(i => i.status === 'upcoming' && i.days_remaining <= 7);
  const open = (i) => setSp({ tab: TAB_FOR[i.kind] || 'gst' }, { replace: true });

  return (
    <div className="tax-root">
      <div className="tax-toolbar">
        <SubTabs active={status} onChange={setStatus} tabs={[{ id: 'open', label: 'Open', count: items.filter(i => i.status !== 'filed').length }, { id: 'overdue', label: 'Overdue', count: overdue.length }, { id: 'filed', label: 'Done' }, { id: 'all', label: 'All' }]} />
        <select className="tax-select" value={type} onChange={e => setType(e.target.value)} aria-label="Tax"><option value="">GST and TDS</option><option value="GST">GST only</option><option value="TDS">TDS only</option></select>
        <span className="tax-spacer" />
        <button type="button" className="pulse-btn-secondary" onClick={load}><RefreshCw size={14} /> Refresh</button>
        <FYSelector compact />
      </div>
      {err && <Note tone="danger" icon={AlertCircle}>{err}</Note>}
      <div className="tax-kpis">
        <Kpi label="Overdue" value={overdue.length} tone={overdue.length ? 'danger' : 'success'} onClick={() => setStatus('overdue')} />
        <Kpi label="Due in 7 days" value={soon.length} onClick={() => setStatus('open')} />
        <Kpi label="Done this year" value={items.filter(i => i.status === 'filed').length} tone="success" onClick={() => setStatus('filed')} />
        <Kpi label="GST filing" value={freq} sub="change in Finance Settings" onClick={() => navigate('/FinanceSettings?open=gstfreq')} />
      </div>
      <Card title={`Due dates — ${fy.label}`} sub="Click a row to open the return or the TDS register" flush>
        <table className="tax-table">
          <thead><tr><th>Due</th><th>Obligation</th><th>Tax</th><th className="num">Amount</th><th>Status</th><th>Reference</th></tr></thead>
          <tbody>
            {list.length === 0 ? <tr><td colSpan={6} className="tax-empty">Nothing {status === 'overdue' ? 'overdue' : 'here'}.</td></tr> : list.map((i, k) => {
              const [tone, label] = STATUS[i.status] || ['muted', i.status];
              return (
                <tr key={`${i.kind}-${i.period || ''}-${i.due_date}-${k}`} className="pulse-row-open" style={{ cursor: 'pointer' }} tabIndex={0} role="button"
                  onClick={() => open(i)} onKeyDown={e => { if (e.key === 'Enter') open(i); }}>
                  <td>{fmtDate(i.due_date)}{i.status !== 'filed' && <div className="tax-card-sub">{i.days_remaining < 0 ? `${-i.days_remaining} days late` : i.days_remaining === 0 ? 'today' : `in ${i.days_remaining} days`}</div>}</td>
                  <td>{i.description}</td>
                  <td>{KIND[i.kind]}</td>
                  <td className="num">{i.amount_due ? inr(i.amount_due) : '—'}</td>
                  <td><Badge tone={tone}>{label}</Badge></td>
                  <td className="tax-mono">{i.reference_no || '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
