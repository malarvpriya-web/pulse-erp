/* Finance Dashboard extras (1 Dec 26).
 *
 *  FilterBar         — custom date range + cost centre / department / project.
 *                      The dimension filters narrow LEDGER figures only (revenue,
 *                      expenses, profit, charts, breakdown): invoices, bills and
 *                      cash carry no cost centre or project in this schema, and no
 *                      finance document carries a branch at all — the bar says so.
 *  OpenItemsPanel    — Receivables / Payables from /finance/dashboard/open-items:
 *                      party filter, ageing buckets that open their documents,
 *                      top 5 parties, DSO / DPO.
 *  BankCashCard      — cash per bank account, ledger vs bank-record source.
 *  CloseStatusCard   — what still stands between today and closing the books.
 *  ComplianceCalendar— next statutory dates; status from data where Pulse has it.
 *  exportDashboardCsv— one CSV of what the dashboard is showing.
 */
import { useMemo, useState } from 'react';
import {
  AlertTriangle, CheckCircle, Landmark, Lock, Unlock, Calendar, Filter, X, ChevronRight,
} from 'lucide-react';
import { fmt } from '../financeUtils';

const BUCKETS = ['Current', '1-30 days', '31-60 days', '61-90 days', '90+ days'];
const BUCKET_COLORS = ['#10b981', '#7c5cf0', '#ef4444', '#b91c1c', '#7f1d1d'];
const fmtDate = (iso) => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—');

/* ── Comparison ─────────────────────────────────────────────────────────── */
/** "+12% vs Oct 2026" — `invert` for costs, where up is bad. */
export function compareText(current, previous, label) {
  if (previous == null) return null;
  if (!previous) return current ? `new vs ₹0 in ${label}` : `no change vs ${label}`;
  const pct = ((current - previous) / Math.abs(previous)) * 100;
  if (Math.abs(pct) < 0.5) return `flat vs ${label}`;
  return `${pct > 0 ? '+' : '−'}${Math.abs(pct).toFixed(0)}% vs ${label}`;
}
export function compareTone(current, previous, invert = false) {
  if (!previous || current === previous) return 'flat';
  const up = current > previous;
  return (invert ? !up : up) ? 'good' : 'bad';
}
export const Compare = ({ current, previous, label, invert }) => {
  const text = compareText(current, previous, label);
  if (!text) return null;
  return <span className={`fd-cmp fd-cmp-${compareTone(current, previous, invert)}`}>{text}</span>;
};

/* ── Filter bar ─────────────────────────────────────────────────────────── */
export function FilterBar({ options, dims, setDims, period, custom, setCustom }) {
  const cc = options?.cost_centers || [];
  const depts = options?.departments || [];
  const projects = options?.projects || [];
  const active = dims.cost_center_id || dims.department || dims.project_id;
  const set = (k, v) => setDims(d => ({
    ...d, [k]: v,
    // cost centre and department are two views of one dimension — pick one
    ...(k === 'cost_center_id' && v ? { department: '' } : {}),
    ...(k === 'department' && v ? { cost_center_id: '' } : {}),
  }));
  return (
    <div className="fd-filterbar no-print">
      <Filter size={14} className="fd-fb-ico" />
      {period === 'custom' && (
        <span className="fd-fb-group">
          <label>From <input type="date" value={custom.from} max={custom.to || undefined}
            onChange={e => setCustom(c => ({ ...c, from: e.target.value }))} /></label>
          <label>To <input type="date" value={custom.to} min={custom.from || undefined}
            onChange={e => setCustom(c => ({ ...c, to: e.target.value }))} /></label>
        </span>
      )}
      <label className="fd-fb-sel">Department
        <select value={dims.department} onChange={e => set('department', e.target.value)}>
          <option value="">All</option>
          {depts.map(d => <option key={d} value={d}>{d}</option>)}
        </select>
      </label>
      <label className="fd-fb-sel">Cost centre
        <select value={dims.cost_center_id} onChange={e => set('cost_center_id', e.target.value)}>
          <option value="">All</option>
          {cc.map(c => <option key={c.id} value={c.id}>{c.name}{c.department && c.department.trim().toLowerCase() !== String(c.name || '').trim().toLowerCase() ? ` · ${c.department}` : ''}</option>)}
        </select>
      </label>
      <label className="fd-fb-sel">Project
        <select value={dims.project_id} onChange={e => set('project_id', e.target.value)}>
          <option value="">All</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.project_code ? `${p.project_code} — ` : ''}{p.project_name}</option>)}
        </select>
      </label>
      {active && (
        <button className="fd-text-btn" onClick={() => setDims({ cost_center_id: '', department: '', project_id: '' })}>
          <X size={12} /> Clear
        </button>
      )}
      <span className="fd-fb-note" title="Invoices, bills, receipts and payments carry no cost centre or project, and no finance document records a branch.">
        {active
          ? 'Filtered: revenue, expenses, profit, charts and breakdown only — balances, ageing and cash are company-wide'
          : 'Department, cost centre and project filter the posted ledger'}
      </span>
    </div>
  );
}

/* ── Receivables / Payables open items ──────────────────────────────────── */
export function OpenItemsPanel({ side, items, loading, periodRevenueOrCost, periodDays, rangeLabel, setPage }) {
  const [party, setParty] = useState('');
  const [bucket, setBucket] = useState('');
  const isAR = side === 'ar';
  const partyLabel = isAR ? 'Customer' : 'Supplier';

  const parties = useMemo(() => {
    const m = new Map();
    for (const it of items) {
      const k = it.party;
      const e = m.get(k) || { party: k, balance: 0, overdue: 0, count: 0, oldest: 0 };
      e.balance += it.balance; e.count += 1;
      if (it.bucket !== 'Current') e.overdue += it.balance;
      e.oldest = Math.max(e.oldest, it.days_overdue || 0);
      m.set(k, e);
    }
    return [...m.values()].sort((a, b) => b.balance - a.balance);
  }, [items]);

  const scoped = party ? items.filter(i => i.party === party) : items;
  const total = scoped.reduce((s, i) => s + i.balance, 0);
  const overdue = scoped.filter(i => i.bucket !== 'Current').reduce((s, i) => s + i.balance, 0);
  const byBucket = BUCKETS.map(b => ({ bucket: b, amount: scoped.filter(i => i.bucket === b).reduce((s, i) => s + i.balance, 0), count: scoped.filter(i => i.bucket === b).length }));
  const shown = bucket ? scoped.filter(i => i.bucket === bucket) : scoped;

  // DSO / DPO = balance ÷ period revenue (or cost) × days in the period.
  const allTotal = items.reduce((s, i) => s + i.balance, 0);
  const days = periodRevenueOrCost > 0 ? Math.round((allTotal / periodRevenueOrCost) * periodDays) : null;

  return (
    <div className="fd-grid">
      <div className="fc8">
        <div className="fd-card">
          <div className="fd-card-hd">
            <span className="fd-card-title">{isAR ? 'Accounts Receivable' : 'Accounts Payable'} — Ageing</span>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' }}>
              <select className="fd-select" value={party} onChange={e => { setParty(e.target.value); setBucket(''); }}
                aria-label={`Filter by ${partyLabel.toLowerCase()}`}>
                <option value="">All {partyLabel.toLowerCase()}s ({parties.length})</option>
                {parties.map(p => <option key={p.party} value={p.party}>{p.party}</option>)}
              </select>
              <button className="fd-text-btn" onClick={() => setPage?.(isAR ? 'CustomerOutstanding' : 'SupplierOutstanding')}>
                {isAR ? 'Customer' : 'Supplier'} Outstanding
              </button>
            </div>
          </div>
          <div className="fd-card-body">
            <div className="fd-aging-kpis">
              <div className="fd-aging-kpi"><span className="fd-aging-label">{isAR ? 'Outstanding' : 'Payable'}{party ? ` · ${party}` : ''}</span><span className="fd-aging-val">{fmt(total)}</span></div>
              <div className="fd-aging-kpi red"><span className="fd-aging-label">Overdue</span><span className="fd-aging-val">{fmt(overdue)}</span></div>
              <div className="fd-aging-kpi"><span className="fd-aging-label">Open {isAR ? 'invoices' : 'bills'}</span><span className="fd-aging-val">{scoped.length}</span></div>
              <div className="fd-aging-kpi" title={`${isAR ? 'Receivables' : 'Payables'} ÷ ${isAR ? 'revenue' : 'expenses'} for ${rangeLabel} × ${periodDays} days`}>
                <span className="fd-aging-label">{isAR ? 'Days to collect (DSO)' : 'Days to pay (DPO)'}</span>
                <span className="fd-aging-val">{days != null ? `${days} d` : '—'}</span>
              </div>
            </div>
            <div className="fd-aging-bars">
              {loading ? <div className="fd-empty"><p>Loading…</p></div>
                : total > 0 ? byBucket.map((a, i) => {
                  const pct = total > 0 ? Math.round((a.amount / total) * 100) : 0;
                  const on = bucket === a.bucket;
                  return (
                    <div key={a.bucket} className={`fd-aging-row fd-aging-click${on ? ' on' : ''}`}
                      role="button" tabIndex={0} aria-pressed={on}
                      title={a.count ? `Show the ${a.count} ${isAR ? 'invoice' : 'bill'}${a.count > 1 ? 's' : ''} in ${a.bucket}` : undefined}
                      onClick={() => setBucket(on ? '' : a.bucket)}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setBucket(on ? '' : a.bucket); } }}>
                      <span className="fd-aging-bucket">{a.bucket}</span>
                      <div className="fd-aging-track"><div className="fd-aging-bar" style={{ width: `${pct}%`, background: BUCKET_COLORS[i] }} /></div>
                      <span className="fd-aging-pct">{pct}%</span>
                      <span className="fd-aging-amt">{fmt(a.amount)}{a.count ? ` · ${a.count}` : ''}</span>
                    </div>
                  );
                })
                : <div className="fd-empty"><CheckCircle size={22} color="#10b981" /><p>Nothing outstanding{party ? ` for ${party}` : ''}</p></div>}
            </div>
          </div>
        </div>
      </div>

      <div className="fc4">
        <div className="fd-card">
          <div className="fd-card-hd"><span className="fd-card-title">Top {isAR ? 'debtors' : 'creditors'}</span></div>
          <div className="fd-card-body">
            {parties.length === 0 ? <div className="fd-empty"><p>None</p></div> : (
              <div className="fd-top-list">
                {parties.slice(0, 5).map((p, i) => (
                  <div key={p.party} className={`fd-top-row${party === p.party ? ' on' : ''}`} role="button" tabIndex={0}
                    onClick={() => { setParty(party === p.party ? '' : p.party); setBucket(''); }}
                    onKeyDown={e => { if (e.key === 'Enter') { setParty(party === p.party ? '' : p.party); setBucket(''); } }}>
                    <span className="fd-top-rank">{i + 1}</span>
                    <span className="fd-top-name" title={p.party}>{p.party}</span>
                    <span className="fd-top-amt">{fmt(p.balance)}
                      {p.overdue > 0 && <em className="fd-top-od">{fmt(p.overdue)} overdue · oldest {p.oldest} d</em>}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="fc12">
        <div className="fd-card">
          <div className="fd-card-hd">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="fd-card-title">Open {isAR ? 'invoices' : 'bills'}{bucket ? ` — ${bucket}` : ''}{party ? ` — ${party}` : ''}</span>
              <span className="fd-badge">{shown.length}</span>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {(bucket || party) && <button className="fd-text-btn" onClick={() => { setBucket(''); setParty(''); }}><X size={12} /> Clear filters</button>}
              <button className="fd-text-btn" onClick={() => setPage?.(isAR ? 'InvoicesNew' : 'SupplierBills')}>{isAR ? 'All invoices' : 'All bills'}</button>
            </div>
          </div>
          <div className="fd-card-body">
            {shown.length === 0 ? <div className="fd-empty"><p>No open {isAR ? 'invoices' : 'bills'}{bucket ? ` in ${bucket}` : ''}</p></div> : (
              <table className="fd-table">
                <thead><tr>
                  <th>{isAR ? 'Invoice #' : 'Bill #'}</th><th>{partyLabel}</th><th>Date</th><th>Due</th>
                  <th>Total</th><th>Balance</th><th>Overdue</th><th>Status</th><th></th>
                </tr></thead>
                <tbody>
                  {shown.slice(0, 50).map(it => (
                    <tr key={it.id}>
                      <td className="fd-td-mono">{it.number}</td>
                      <td>{it.party}</td>
                      <td>{fmtDate(it.doc_date)}</td>
                      <td>{fmtDate(it.due_date)}</td>
                      <td className="fd-td-amt">{fmt(it.total)}</td>
                      <td className="fd-td-amt">{fmt(it.balance)}</td>
                      <td className={it.days_overdue > 0 ? 'fd-td-red' : ''}>{it.days_overdue > 0 ? `${it.days_overdue} d` : '—'}</td>
                      <td><span className="fd-status-badge">{it.approval_status && it.approval_status !== 'Approved' ? `${it.status} · ${it.approval_status}` : it.status}</span></td>
                      <td><button className="fd-action-btn" aria-label={`Open ${it.number}`} onClick={() => setPage?.(isAR ? 'InvoicesNew' : 'SupplierBills')}><ChevronRight size={14} /></button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {shown.length > 50 && <p className="fd-more">Showing 50 of {shown.length} — open the full list for the rest.</p>}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── Banks ──────────────────────────────────────────────────────────────── */
export function BankCashCard({ banks, setPage }) {
  const total = (banks || []).reduce((s, b) => s + (b.balance || 0), 0);
  return (
    <div className="fd-card">
      <div className="fd-card-hd">
        <span className="fd-card-title">Cash by Bank Account</span>
        <button className="fd-text-btn" onClick={() => setPage?.('BankAccounts')}>Bank Accounts</button>
      </div>
      <div className="fd-card-body">
        {!banks?.length ? (
          <div className="fd-empty"><Landmark size={22} color="#9ca3af" /><p>No active bank accounts</p>
            <button className="fd-text-btn" onClick={() => setPage?.('BankAccounts')}>Add a bank account</button></div>
        ) : (
          <>
            {banks.map(b => (
              <div key={b.id} className="fd-bank-row">
                <Landmark size={14} />
                <span className="fd-bank-name">{b.name}{b.account_last4 ? ` ··${b.account_last4}` : ''}</span>
                <span className={`fd-bank-src ${b.source}`}>{b.source === 'ledger' ? 'books' : 'bank record — not linked'}</span>
                {b.unreconciled > 0 && <span className="fd-bank-unrec">{b.unreconciled} unreconciled</span>}
                <span className="fd-bank-amt">{fmt(b.balance)}</span>
              </div>
            ))}
            <div className="fd-bank-total"><span>Total</span><strong>{fmt(total)}</strong></div>
          </>
        )}
      </div>
    </div>
  );
}

/* ── Month-end close ────────────────────────────────────────────────────── */
export function CloseStatusCard({ close, setPage }) {
  if (!close) return null;
  const items = [
    { label: 'Journals waiting to be posted', n: close.draft_journals, page: 'AccountingEngine' },
    { label: 'Invoices not posted to the books', n: close.invoices_not_posted, page: 'InvoicesNew' },
    { label: 'Approved bills not posted', n: close.approved_bills_not_posted, page: 'SupplierBills' },
    { label: 'Unreconciled bank transactions', n: close.unreconciled_bank_txns, page: 'BankAccounts' },
  ];
  const open = items.filter(i => i.n > 0).length;
  const p = close.period;
  return (
    <div className="fd-card">
      <div className="fd-card-hd">
        <span className="fd-card-title">Month-end Close</span>
        <button className="fd-text-btn" onClick={() => setPage?.('PeriodClosing')}>Period Closing</button>
      </div>
      <div className="fd-card-body">
        <div className={`fd-close-period ${p?.status === 'closed' ? 'closed' : 'open'}`}>
          {p?.status === 'closed' ? <Lock size={14} /> : <Unlock size={14} />}
          <span>{p ? `${p.name} — ${p.status}` : 'No accounting period covers today'}</span>
        </div>
        {items.map(i => (
          <div key={i.label} className="fd-close-row" role="button" tabIndex={0}
            onClick={() => setPage?.(i.page)} onKeyDown={e => { if (e.key === 'Enter') setPage?.(i.page); }}>
            {i.n > 0 ? <AlertTriangle size={13} color="#b45309" /> : <CheckCircle size={13} color="#10b981" />}
            <span>{i.label}</span>
            <strong className={i.n > 0 ? 'warn' : ''}>{i.n}</strong>
          </div>
        ))}
        <p className="fd-close-sum">{open === 0 ? 'Nothing blocking the close.' : `${open} item${open > 1 ? 's' : ''} to clear before closing.`}</p>
      </div>
    </div>
  );
}

/* ── Compliance calendar ────────────────────────────────────────────────── */
/**
 * Next due date of each statutory item. Status comes from data where Pulse has
 * it (GST filing marks, TDS deposits); the rest say "not tracked in Pulse"
 * rather than pretending.
 */
export function buildCalendar({ gstr1Status, gstr3bStatus, gstPeriodLabel, tdsPending, tdsQuarterLabel, dueDays = {} }) {
  // Due days from Tax & Compliance → Settings (1 Dec 26); 11 / 20 / 7 by default.
  const d1 = Number(dueDays.gstr1_due_day) || 11, d3 = Number(dueDays.gstr3b_due_day) || 20, dT = Number(dueDays.tds_payment_due_day) || 7;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const y = today.getFullYear(), m = today.getMonth();
  const dt = (yy, mm, dd) => new Date(yy, mm, dd);
  const nextOf = (dates) => dates.map(d => d).sort((a, b) => a - b).find(d => d >= today) || null;
  const rows = [];
  rows.push({ name: `GSTR-1 · ${gstPeriodLabel}`, due: dt(y, m, d1), status: gstr1Status, tracked: true, page: 'TaxManagement' });
  rows.push({ name: `GSTR-3B · ${gstPeriodLabel}`, due: dt(y, m, d3), status: gstr3bStatus, tracked: true, page: 'TaxManagement' });
  rows.push({
    name: `TDS deposit · ${tdsQuarterLabel}`,
    due: today.getDate() > dT ? dt(y, m + 1, dT) : dt(y, m, dT),
    status: tdsPending > 0 ? (today.getDate() > dT ? 'Overdue' : 'Due') : 'Clear',
    note: tdsPending > 0 ? `${fmt(tdsPending)} waiting` : 'nothing pending', tracked: true, page: 'TaxManagement',
  });
  const fyQReturns = [dt(y, 6, 31), dt(y, 9, 31), dt(y + 1, 0, 31), dt(y, 4, 31), dt(y + 1, 4, 31)];
  rows.push({ name: 'TDS quarterly return (24Q / 26Q)', due: nextOf(fyQReturns), status: 'Not tracked', tracked: false });
  const adv = [dt(y, 5, 15), dt(y, 8, 15), dt(y, 11, 15), dt(y, 2, 15), dt(y + 1, 2, 15), dt(y + 1, 5, 15)];
  rows.push({ name: 'Advance tax instalment', due: nextOf(adv), status: 'Not tracked', tracked: false });
  rows.push({ name: 'GSTR-9 annual return', due: nextOf([dt(y, 11, 31), dt(y + 1, 11, 31)]), status: 'Not tracked', tracked: false });
  return rows.map(r => ({ ...r, days: r.due ? Math.round((r.due - today) / 86400000) : null }))
    .sort((a, b) => (a.days ?? 9999) - (b.days ?? 9999));
}

export function ComplianceCalendar({ rows, setPage }) {
  return (
    <div className="fd-card">
      <div className="fd-card-hd">
        <span className="fd-card-title">Compliance Calendar</span>
        <button className="fd-text-btn" onClick={() => setPage?.('TaxManagement')}>Tax & Compliance</button>
      </div>
      <div className="fd-card-body">
        {rows.map(r => {
          const tone = r.status === 'Filed' || r.status === 'Clear' ? 'ok'
            : r.status === 'Overdue' ? 'bad' : r.tracked ? 'warn' : 'na';
          return (
            <div key={r.name} className="fd-cal-row" role={r.page ? 'button' : undefined} tabIndex={r.page ? 0 : undefined}
              onClick={r.page ? () => setPage?.(r.page) : undefined}>
              <Calendar size={13} />
              <span className="fd-cal-name">{r.name}{r.note ? <em> · {r.note}</em> : null}</span>
              <span className="fd-cal-date">{r.due ? r.due.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—'}
                {r.days != null && <em>{r.days < 0 ? `${-r.days} d ago` : r.days === 0 ? 'today' : `in ${r.days} d`}</em>}
              </span>
              <span className={`fd-cal-status ${tone}`}>{r.status}</span>
            </div>
          );
        })}
        <p className="fd-close-sum">“Not tracked” items have no filing record in Pulse yet — keep them in your own calendar.</p>
      </div>
    </div>
  );
}

/* ── Export ─────────────────────────────────────────────────────────────── */
export function exportDashboardCsv(filename, sections) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [];
  for (const [title, rows] of sections) {
    lines.push(esc(title));
    for (const r of rows) lines.push(r.map(esc).join(','));
    lines.push('');
  }
  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
