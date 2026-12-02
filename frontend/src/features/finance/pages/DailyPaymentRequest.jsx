/**
 * Daily Payment Request (2 Dec 26).
 *
 * Owner's rule: every day Finance lists what it wants to pay — supplier
 * bills, expense claims, advances, loans, salary, F&F, stipends, TDS/TCS,
 * PF/ESI/PT/LWF, GST and anything else — with a reason and an amount. The
 * super admin (the only management) approves or rejects each line. Nothing is
 * paid unless its line is approved: every pay screen refuses otherwise.
 *
 * Backend: /finance/daily-payments (dailyPaymentRequest.routes.js). The page
 * never decides who may approve — `meta.can.decide` comes from the server.
 */
import { useState, useEffect, useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ClipboardCheck, Plus, Send, Check, X, RotateCcw, Trash2, Edit2, AlertTriangle,
  CheckCircle, Clock, IndianRupee, ShieldCheck, ShieldOff, CalendarDays, Info,
} from 'lucide-react';
import api from '@/services/api/client';
import { useAuth } from '@/context/AuthContext';
import { PageHero, PageShell } from '@/components/pulse-ui';
import { fmtFull, today as todayStr } from '../financeUtils';
import './DailyPaymentRequest.css';

const TABS = [
  { key: 'request',  label: 'Payment Request' },
  { key: 'approved', label: 'Approved — To Pay' },
  { key: 'history',  label: 'History' },
];

const LINE_STATUS = {
  draft:     { label: 'Not sent',          tone: 'grey'   },
  pending:   { label: 'Awaiting approval', tone: 'violet' },
  approved:  { label: 'Approved',          tone: 'green'  },
  rejected:  { label: 'Rejected',          tone: 'red'    },
  paid:      { label: 'Paid',              tone: 'teal'   },
  cancelled: { label: 'Withdrawn',         tone: 'grey'   },
};
const REQ_STATUS = {
  draft:     { label: 'Draft — not sent',  tone: 'grey'   },
  submitted: { label: 'Awaiting approval', tone: 'violet' },
  decided:   { label: 'Decided',           tone: 'green'  },
};

// Where each approved payment is actually made — the screen whose pay button the gate guards.
const PAY_FROM = {
  supplier_bill:     'Payables → Supplier Bills (Record payment), a Payment Batch, or an issued cheque',
  expense_claim:     'Travel Desk → Expense Claims (Record payment)',
  travel_advance:    'Travel Desk → Advances (Disburse)',
  employee_loan:     'Payroll → Loans & Advances (Record payout)',
  salary:            'Payroll → Payment (Mark paid)',
  fnf:               'Exit → Full & Final (Record payment)',
  intern_stipend:    'Internships → Stipends (Pay)',
  tds:               'Tax & Compliance → TDS (Mark deposited)',
  tcs:               'Tax & Compliance → TCS (Mark deposited)',
  payroll_statutory: 'Payroll → Statutory Dues (Record payment)',
  gst:               'Tax & Compliance → GST → Payments (Record payment)',
  other:             'Accounting → Payment voucher (choose this line), or an issued cheque',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = (s) => {
  if (!s) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s));
  if (!m) return String(s);
  return `${m[3]} ${MONTHS[Number(m[2]) - 1]} ${m[1].slice(2)}`;
};
const errText = (e, fallback) => {
  const d = e?.response?.data;
  if (d?.problems?.length) {
    const list = d.problems.map(p => (typeof p === 'string' ? p : p.error)).join('; ');
    return `${d.error || fallback}: ${list}`;
  }
  return d?.error || d?.message || fallback;
};
const Pill = ({ tone, children }) => <span className={`dpr-pill dpr-pill--${tone}`}>{children}</span>;

export default function DailyPaymentRequest() {
  const { hasPermission } = useAuth();
  const canAdd = hasPermission('finance', 'add');
  const canEdit = hasPermission('finance', 'edit');
  const [params, setParams] = useSearchParams();

  const [tab, setTab] = useState(TABS.some(t => t.key === params.get('tab')) ? params.get('tab') : 'request');
  const [meta, setMeta] = useState(null);
  const [summary, setSummary] = useState(null);
  const [date, setDate] = useState(todayStr());
  const [request, setRequest] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [toast, setToast] = useState(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(null);
  const [confirm, setConfirm] = useState(null);   // { kind, line?, title, needReason }
  const [decisions, setDecisions] = useState({});  // line_id → { amount, note }

  const canDecide = !!meta?.can?.decide;
  const showToast = (msg, type = 'success') => { setToast({ msg, type }); setTimeout(() => setToast(null), 4500); };

  const loadSummary = useCallback(async () => {
    try { setSummary((await api.get('/finance/daily-payments/summary')).data); } catch { /* strip only */ }
  }, []);

  const loadRequest = useCallback(async ({ id, forDate } = {}) => {
    setLoading(true); setLoadError('');
    try {
      const r = id
        ? (await api.get(`/finance/daily-payments/${id}`)).data
        : (await api.get(`/finance/daily-payments/date/${forDate}`)).data;
      setRequest(r || null);
      if (r?.request_date) setDate(r.request_date);
      setDecisions({});
    } catch (e) {
      setLoadError(errText(e, 'The payment request could not be loaded'));
    } finally { setLoading(false); }
  }, []);

  useEffect(() => {
    (async () => {
      try { setMeta((await api.get('/finance/daily-payments/meta')).data); }
      catch (e) { setLoadError(errText(e, 'Daily payments could not be loaded')); }
    })();
    loadSummary();
    const id = params.get('id');
    loadRequest(id ? { id } : { forDate: todayStr() });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refresh = useCallback(async (r) => {
    if (r) { setRequest(r); setDecisions({}); } else if (request?.id) await loadRequest({ id: request.id });
    loadSummary();
  }, [request?.id, loadRequest, loadSummary]);

  const switchTab = (k) => {
    setTab(k);
    const next = new URLSearchParams(params); next.set('tab', k); setParams(next, { replace: true });
  };

  const act = async (fn, okMsg) => {
    setBusy(true);
    try {
      const r = await fn();
      if (okMsg) showToast(okMsg);
      return r;
    } catch (e) {
      showToast(errText(e, 'That did not work'), 'error');
      return null;
    } finally { setBusy(false); }
  };

  const startRequest = async () => {
    const r = await act(() => api.post('/finance/daily-payments', { request_date: date }), `Payment request for ${fmtDate(date)} started`);
    if (r) refresh(r.data);
  };
  const submit = async () => {
    const r = await act(() => api.post(`/finance/daily-payments/${request.id}/submit`), 'Sent to the super admin for approval');
    if (r) refresh(r.data);
  };
  const withdraw = async (line, reason) => {
    const r = await act(() => api.delete(`/finance/daily-payments/${request.id}/lines/${line.id}`, { data: { reason } }),
      line.status === 'draft' ? 'Removed' : 'Withdrawn');
    if (r) refresh(r.data);
  };
  const decide = async (list) => {
    const r = await act(() => api.post(`/finance/daily-payments/${request.id}/decide`, { decisions: list }), 'Decision saved');
    if (r) refresh(r.data);
  };
  const revoke = async (line, reason) => {
    const r = await act(() => api.post(`/finance/daily-payments/${request.id}/lines/${line.id}/revoke`, { reason }), 'Approval revoked');
    if (r) refresh(r.data);
  };
  const toggleRule = async () => {
    const next = !meta.settings.required;
    const r = await act(() => api.put('/finance/daily-payments/settings', { required: next }),
      next ? 'Payments now need approval' : 'Approval rule switched off');
    if (r) setMeta(m => ({ ...m, settings: r.data }));
  };

  const lines = request?.lines || [];
  const pendingLines = lines.filter(l => l.status === 'pending');
  const draftLines = lines.filter(l => l.status === 'draft');
  const totals = request?.totals;
  const isToday = date === todayStr();

  const decisionFor = (l) => decisions[l.id] || { amount: l.amount, note: '' };
  const setDecision = (l, patch) => setDecisions(d => ({ ...d, [l.id]: { ...decisionFor(l), ...patch } }));
  const decideOne = (l, decision) => {
    const d = decisionFor(l);
    if (decision === 'reject' && !String(d.note || '').trim()) { showToast('Write the reason for rejecting in the note box', 'error'); return; }
    decide([{ line_id: l.id, decision, amount: decision === 'approve' ? d.amount : undefined, note: d.note }]);
  };
  const approveAll = () => decide(pendingLines.map(l => ({ line_id: l.id, decision: 'approve', amount: decisionFor(l).amount, note: decisionFor(l).note })));

  return (
    <PageShell className="dpr-root" dock={
      <>
        <PageHero
          icon={ClipboardCheck}
          eyebrow="Finance"
          title="Daily Payment Request"
          tone="emerald"
          subtitle="Finance lists today's payments with a reason; the super admin approves each one. Only approved payments can be paid."
          tiles={summary ? [
            { label: 'Awaiting approval', value: `${fmtFull(summary.pending)} · ${summary.pending_count}` },
            { label: 'Approved, not yet paid', value: `${fmtFull(summary.approved_unpaid)} · ${summary.approved_unpaid_count}`, onClick: () => switchTab('approved') },
            { label: 'Paid today', value: fmtFull(summary.paid_today) },
          ] : undefined}
          actions={meta && (
            canDecide ? (
              <button type="button" className={`plh-cta${meta.settings.required ? ' plh-cta--ghost' : ''}`} onClick={toggleRule} disabled={busy}
                title="Only the super admin can change this">
                {meta.settings.required ? <ShieldCheck size={15} /> : <ShieldOff size={15} />}
                {meta.settings.required ? 'Approval rule: ON' : 'Approval rule: OFF — turn on'}
              </button>
            ) : (
              <span className="dpr-rule">{meta.settings.required ? <ShieldCheck size={14} /> : <ShieldOff size={14} />}
                {meta.settings.required ? 'Payments need super admin approval' : 'Approval rule is off'}</span>
            )
          )}
        />
        <div className="dpr-tabs" role="tablist">
          {TABS.map(t => (
            <button key={t.key} type="button" role="tab" aria-selected={tab === t.key}
              className={`dpr-tab${tab === t.key ? ' active' : ''}`} onClick={() => switchTab(t.key)}>{t.label}</button>
          ))}
        </div>
      </>
    }>
      {toast && (
        <div className={`dpr-toast dpr-toast--${toast.type}`} role="status">
          {toast.type === 'success' ? <CheckCircle size={15} /> : <AlertTriangle size={15} />} {toast.msg}
        </div>
      )}

      {tab === 'request' && (
        <section className="dpr-section">
          <div className="dpr-toolbar">
            <label className="dpr-date">
              <CalendarDays size={15} />
              <span>Payment day</span>
              <input type="date" value={date}
                onChange={e => { setDate(e.target.value); loadRequest({ forDate: e.target.value }); }} aria-label="Payment day" />
            </label>
            {!isToday && <button type="button" className="pulse-btn-secondary" onClick={() => { const d = todayStr(); setDate(d); loadRequest({ forDate: d }); }}>Today</button>}
            <div className="dpr-toolbar-spacer" />
            {request && canAdd && (
              <button type="button" className="pulse-btn-secondary" onClick={() => setAdding(true)} disabled={busy}><Plus size={15} /> Add payments</button>
            )}
            {request && canEdit && draftLines.length > 0 && (
              <button type="button" className="pulse-btn-primary" onClick={submit} disabled={busy}>
                <Send size={15} /> Send {draftLines.length} for approval · {fmtFull(totals.draft)}
              </button>
            )}
            {request && canDecide && pendingLines.length > 1 && (
              <button type="button" className="pulse-btn-primary" onClick={approveAll} disabled={busy}><Check size={15} /> Approve all {pendingLines.length}</button>
            )}
          </div>

          {loadError && <div className="dpr-error"><AlertTriangle size={15} /> {loadError}</div>}
          {loading && <div className="dpr-empty">Loading…</div>}

          {!loading && !loadError && !request && (
            <div className="dpr-empty">
              <ClipboardCheck size={34} />
              <h3>No payment request for {fmtDate(date)}</h3>
              <p>Start the day's request, add everything Finance plans to pay with the reason, and send it to the super admin.</p>
              {canAdd && date >= todayStr() && (
                <button type="button" className="pulse-btn-primary" onClick={startRequest} disabled={busy}><Plus size={15} /> Start request for {fmtDate(date)}</button>
              )}
              {date < todayStr() && <p className="dpr-muted">Requests are made for today or a later day.</p>}
            </div>
          )}

          {!loading && request && (
            <>
              <div className="dpr-head">
                <div>
                  <div className="dpr-head-title">{request.request_number} <Pill tone={REQ_STATUS[request.status]?.tone}>{REQ_STATUS[request.status]?.label}</Pill></div>
                  <div className="dpr-muted">
                    Prepared by {request.created_by_name || '—'}
                    {request.submitted_at && <> · sent {fmtDate(String(request.submitted_at).slice(0, 10))} by {request.submitted_by_name || '—'}</>}
                    {request.decided_at && <> · decided by {request.decided_by_name || 'super admin'}</>}
                  </div>
                  {request.notes && <div className="dpr-notes">{request.notes}</div>}
                </div>
                <div className="dpr-head-totals">
                  <div><span>Requested</span><strong>{fmtFull(totals.requested)}</strong></div>
                  <div><span>Approved</span><strong className="is-good">{fmtFull(totals.approved)}</strong></div>
                  <div><span>Rejected</span><strong className="is-bad">{fmtFull(totals.rejected)}</strong></div>
                  <div><span>Paid</span><strong>{fmtFull(totals.paid)}</strong></div>
                </div>
              </div>

              {canDecide && pendingLines.length > 0 && (
                <div className="dpr-callout"><Info size={15} /> {pendingLines.length === 1 ? '1 payment waits' : `${pendingLines.length} payments wait`} for your decision. You can lower an amount before approving; rejecting needs a reason in the note.</div>
              )}

              {lines.length === 0 ? (
                <div className="dpr-empty dpr-empty--small">
                  <p>Nothing on this request yet.</p>
                  {canAdd && <button type="button" className="pulse-btn-primary" onClick={() => setAdding(true)}><Plus size={15} /> Add payments</button>}
                </div>
              ) : (
                <div className="dpr-table-wrap">
                  <table className="dpr-table">
                    <thead>
                      <tr>
                        <th>Type</th><th>Payee</th><th>Reference</th><th>Due</th>
                        <th className="num">Amount</th><th>Reason</th><th>Status</th>
                        <th className="num">Approved / Paid</th><th aria-label="Actions" />
                      </tr>
                    </thead>
                    <tbody>
                      {lines.map(l => {
                        const st = LINE_STATUS[l.status] || { label: l.status, tone: 'grey' };
                        const d = decisionFor(l);
                        return (
                          <tr key={l.id} className={l.status === 'cancelled' || l.status === 'rejected' ? 'is-dim' : ''}>
                            <td><span className="dpr-type">{l.type_label}</span></td>
                            <td className="dpr-strong">{l.payee_name}</td>
                            <td>{l.reference || '—'}</td>
                            <td>{fmtDate(l.due_date)}</td>
                            <td className="num dpr-strong">{fmtFull(l.amount)}</td>
                            <td className="dpr-reason">{l.reason}
                              {l.decision_note && <div className="dpr-note">Super admin: {l.decision_note}</div>}
                              {l.cancel_reason && <div className="dpr-note">{l.cancel_reason}</div>}
                            </td>
                            <td><Pill tone={st.tone}>{st.label}</Pill></td>
                            <td className="num">
                              {l.approved_amount != null ? fmtFull(l.approved_amount) : '—'}
                              {Number(l.paid_amount) > 0 && <div className="dpr-muted">paid {fmtFull(l.paid_amount)}</div>}
                            </td>
                            <td className="dpr-actions">
                              {l.status === 'pending' && canDecide && (
                                <div className="dpr-decide">
                                  {(l.source_type === 'supplier_bill' || meta?.types?.find(t => t.key === l.source_type)?.manual) && (
                                    <input type="number" min="0" step="0.01" value={d.amount} aria-label="Amount to approve"
                                      onChange={e => setDecision(l, { amount: e.target.value })} />
                                  )}
                                  <input type="text" placeholder="Note (needed to reject)" value={d.note} aria-label="Decision note"
                                    onChange={e => setDecision(l, { note: e.target.value })} />
                                  <button type="button" className="dpr-icon dpr-icon--ok" title="Approve" onClick={() => decideOne(l, 'approve')} disabled={busy}><Check size={15} /></button>
                                  <button type="button" className="dpr-icon dpr-icon--bad" title="Reject" onClick={() => decideOne(l, 'reject')} disabled={busy}><X size={15} /></button>
                                </div>
                              )}
                              {l.status === 'draft' && canEdit && (
                                <>
                                  <button type="button" className="dpr-icon" title="Edit" onClick={() => setEditing(l)}><Edit2 size={14} /></button>
                                  <button type="button" className="dpr-icon dpr-icon--bad" title="Remove" onClick={() => withdraw(l)}><Trash2 size={14} /></button>
                                </>
                              )}
                              {['pending', 'approved'].includes(l.status) && canEdit && !canDecide && (
                                <button type="button" className="dpr-icon" title="Withdraw"
                                  onClick={() => setConfirm({ kind: 'withdraw', line: l, title: `Withdraw ${l.reference || l.payee_name}?`, needReason: false })}><RotateCcw size={14} /></button>
                              )}
                              {l.status === 'approved' && canDecide && (
                                <button type="button" className="dpr-icon" title="Revoke approval"
                                  onClick={() => setConfirm({ kind: 'revoke', line: l, title: `Revoke the approval of ${l.reference || l.payee_name}?`, needReason: true })}><RotateCcw size={14} /></button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {tab === 'approved' && <ApprovedTab />}
      {tab === 'history' && <HistoryTab onOpen={(r) => { setTab('request'); loadRequest({ id: r.id }); }} />}

      {adding && request && (
        <AddPaymentsDialog
          request={request}
          types={meta?.types || []}
          onClose={() => setAdding(false)}
          onAdded={(r) => { setAdding(false); refresh(r); showToast('Added — send them for approval when the list is complete'); }}
        />
      )}
      {editing && (
        <EditLineDialog
          line={editing}
          manual={!!meta?.types?.find(t => t.key === editing.source_type)?.manual}
          onClose={() => setEditing(null)}
          onSave={async (body) => {
            const r = await act(() => api.put(`/finance/daily-payments/${request.id}/lines/${editing.id}`, body), 'Saved');
            if (r) { setEditing(null); refresh(r.data); }
          }}
        />
      )}
      {confirm && (
        <ReasonDialog
          title={confirm.title}
          needReason={confirm.needReason}
          onClose={() => setConfirm(null)}
          onConfirm={async (reason) => {
            const c = confirm; setConfirm(null);
            if (c.kind === 'withdraw') await withdraw(c.line, reason);
            if (c.kind === 'revoke') await revoke(c.line, reason);
          }}
        />
      )}
    </PageShell>
  );
}

// ── Add payments: pick due records by type, or type in a GST / other payment ─────

function AddPaymentsDialog({ request, types, onClose, onAdded }) {
  const [dueSummary, setDueSummary] = useState([]);
  const [type, setType] = useState('supplier_bill');
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [picked, setPicked] = useState({});  // source_id → { amount, reason }
  const [sameReason, setSameReason] = useState('');
  const [manual, setManual] = useState({ payee_name: '', reference: '', amount: '', due_date: '', reason: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const isManual = !!types.find(t => t.key === type)?.manual;

  useEffect(() => {
    api.get('/finance/daily-payments/due-summary').then(r => setDueSummary(r.data)).catch(() => {});
  }, []);
  useEffect(() => {
    setPicked({}); setError('');
    if (isManual) { setItems([]); return; }
    setLoading(true);
    api.get('/finance/daily-payments/due', { params: { type } })
      .then(r => setItems(r.data))
      .catch(e => setError(errText(e, 'The due list could not be loaded')))
      .finally(() => setLoading(false));
  }, [type, isManual]);

  const countOf = (k) => dueSummary.find(d => d.type === k)?.count;
  const toggle = (it) => setPicked(p => {
    const n = { ...p };
    if (n[it.source_id]) delete n[it.source_id]; else n[it.source_id] = { amount: it.amount, reason: '' };
    return n;
  });
  const pickedList = Object.entries(picked);
  const pickedTotal = pickedList.reduce((s, [, v]) => s + (Number(v.amount) || 0), 0);

  const save = async () => {
    setError('');
    let lines;
    if (isManual) {
      lines = [{ source_type: type, ...manual }];
    } else {
      if (!pickedList.length) { setError('Tick the payments to add'); return; }
      lines = pickedList.map(([sid, v]) => ({ source_type: type, source_id: sid, amount: v.amount, reason: (v.reason || sameReason).trim() }));
      if (lines.some(l => !l.reason)) { setError('Every payment needs a reason — type one per row, or one for all'); return; }
    }
    setSaving(true);
    try {
      const r = await api.post(`/finance/daily-payments/${request.id}/lines`, { lines });
      onAdded(r.data);
    } catch (e) { setError(errText(e, 'The payments could not be added')); }
    finally { setSaving(false); }
  };

  return (
    <div className="dpr-overlay" onClick={onClose}>
      <div className="dpr-dialog dpr-dialog--wide" role="dialog" aria-modal="true" aria-label="Add payments" onClick={e => e.stopPropagation()}>
        <div className="dpr-dialog-head">
          <h3>Add payments to {request.request_number}</h3>
          <button type="button" className="dpr-icon" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        <div className="dpr-add">
          <nav className="dpr-add-types" aria-label="Payment type">
            {types.map(t => (
              <button key={t.key} type="button" className={`dpr-add-type${type === t.key ? ' active' : ''}`} onClick={() => setType(t.key)}>
                <span>{t.label}</span>
                {!t.manual && countOf(t.key) != null && <span className={`dpr-count${countOf(t.key) ? '' : ' is-zero'}`}>{countOf(t.key)}</span>}
              </button>
            ))}
          </nav>
          <div className="dpr-add-body">
            {isManual ? (
              <div className="dpr-form">
                <p className="dpr-muted">For payments with no record in Pulse yet (rent, utilities, GST interest or late fee, refunds…). Once approved, pay it with a payment voucher or an issued cheque that names this line.</p>
                <label>Payee<input value={manual.payee_name} onChange={e => setManual(m => ({ ...m, payee_name: e.target.value }))} placeholder="Who is being paid" /></label>
                <label>Reference<input value={manual.reference} onChange={e => setManual(m => ({ ...m, reference: e.target.value }))} placeholder="Invoice / agreement no." /></label>
                <div className="dpr-form-row">
                  <label>Amount (₹)<input type="number" min="0" step="0.01" value={manual.amount} onChange={e => setManual(m => ({ ...m, amount: e.target.value }))} /></label>
                  <label>Due date<input type="date" value={manual.due_date} onChange={e => setManual(m => ({ ...m, due_date: e.target.value }))} /></label>
                </div>
                <label>Reason<textarea rows={2} value={manual.reason} onChange={e => setManual(m => ({ ...m, reason: e.target.value }))} placeholder="Why it must be paid today" /></label>
              </div>
            ) : (
              <>
                {loading && <div className="dpr-empty dpr-empty--small">Loading…</div>}
                {!loading && !items.length && <div className="dpr-empty dpr-empty--small"><p>Nothing of this type is ready to be paid (or it is already on an open request).</p></div>}
                {!loading && items.length > 0 && (
                  <>
                    <label className="dpr-same-reason">Reason for all ticked rows (a row's own reason wins)
                      <input value={sameReason} onChange={e => setSameReason(e.target.value)} placeholder="e.g. Due this week — supplier on credit hold" />
                    </label>
                    <div className="dpr-table-wrap dpr-table-wrap--dialog">
                      <table className="dpr-table">
                        <thead><tr><th aria-label="Pick" /><th>Payee</th><th>Reference</th><th>Due</th><th className="num">Due amount</th><th className="num">Pay now</th><th>Reason</th></tr></thead>
                        <tbody>
                          {items.map(it => {
                            const p = picked[it.source_id];
                            return (
                              <tr key={it.source_id} className={p ? 'is-picked' : ''}>
                                <td><input type="checkbox" checked={!!p} onChange={() => toggle(it)} aria-label={`Pick ${it.reference || it.payee_name}`} /></td>
                                <td className="dpr-strong">{it.payee_name}{it.detail && <div className="dpr-muted">{it.detail}</div>}</td>
                                <td>{it.reference || '—'}</td>
                                <td>{fmtDate(it.due_date)}</td>
                                <td className="num">{fmtFull(it.amount)}</td>
                                <td className="num">
                                  {p && type === 'supplier_bill'
                                    ? <input type="number" min="0" max={it.amount} step="0.01" value={p.amount} aria-label="Amount to pay"
                                        onChange={e => setPicked(x => ({ ...x, [it.source_id]: { ...x[it.source_id], amount: e.target.value } }))} />
                                    : p ? fmtFull(p.amount) : '—'}
                                </td>
                                <td>{p && <input value={p.reason} placeholder={sameReason || 'Reason'} aria-label="Reason"
                                  onChange={e => setPicked(x => ({ ...x, [it.source_id]: { ...x[it.source_id], reason: e.target.value } }))} />}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </>
            )}
            {error && <div className="dpr-error"><AlertTriangle size={15} /> {error}</div>}
          </div>
        </div>
        <div className="dpr-dialog-foot">
          {!isManual && pickedList.length > 0 && <span className="dpr-muted">{pickedList.length} picked · {fmtFull(pickedTotal)}</span>}
          <div className="dpr-toolbar-spacer" />
          <button type="button" className="pulse-btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="pulse-btn-primary" onClick={save} disabled={saving}><Plus size={15} /> {saving ? 'Adding…' : 'Add to request'}</button>
        </div>
      </div>
    </div>
  );
}

function EditLineDialog({ line, manual, onClose, onSave }) {
  const [f, setF] = useState({ amount: line.amount, reason: line.reason, due_date: line.due_date || '', payee_name: line.payee_name, reference: line.reference || '' });
  const partOk = manual || line.source_type === 'supplier_bill';
  return (
    <div className="dpr-overlay" onClick={onClose}>
      <div className="dpr-dialog" role="dialog" aria-modal="true" aria-label="Edit payment" onClick={e => e.stopPropagation()}>
        <div className="dpr-dialog-head"><h3>Edit {line.reference || line.payee_name}</h3>
          <button type="button" className="dpr-icon" onClick={onClose} aria-label="Close"><X size={16} /></button></div>
        <div className="dpr-form">
          {manual && <label>Payee<input value={f.payee_name} onChange={e => setF({ ...f, payee_name: e.target.value })} /></label>}
          {manual && <label>Reference<input value={f.reference} onChange={e => setF({ ...f, reference: e.target.value })} /></label>}
          <div className="dpr-form-row">
            <label>Amount (₹)<input type="number" min="0" step="0.01" value={f.amount} disabled={!partOk} onChange={e => setF({ ...f, amount: e.target.value })} /></label>
            <label>Due date<input type="date" value={f.due_date} onChange={e => setF({ ...f, due_date: e.target.value })} /></label>
          </div>
          {!partOk && <p className="dpr-muted">{line.type_label} is paid in full.</p>}
          <label>Reason<textarea rows={2} value={f.reason} onChange={e => setF({ ...f, reason: e.target.value })} /></label>
        </div>
        <div className="dpr-dialog-foot"><div className="dpr-toolbar-spacer" />
          <button type="button" className="pulse-btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="pulse-btn-primary" onClick={() => onSave(manual ? f : { amount: f.amount, reason: f.reason, due_date: f.due_date })}>Save</button>
        </div>
      </div>
    </div>
  );
}

function ReasonDialog({ title, needReason, onClose, onConfirm }) {
  const [reason, setReason] = useState('');
  return (
    <div className="dpr-overlay" onClick={onClose}>
      <div className="dpr-dialog" role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()}>
        <div className="dpr-dialog-head"><h3>{title}</h3>
          <button type="button" className="dpr-icon" onClick={onClose} aria-label="Close"><X size={16} /></button></div>
        <div className="dpr-form">
          <label>Reason{needReason ? '' : ' (optional)'}<textarea rows={3} autoFocus value={reason} onChange={e => setReason(e.target.value)} /></label>
        </div>
        <div className="dpr-dialog-foot"><div className="dpr-toolbar-spacer" />
          <button type="button" className="pulse-btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="pulse-btn-primary" disabled={needReason && !reason.trim()} onClick={() => onConfirm(reason.trim())}>Confirm</button>
        </div>
      </div>
    </div>
  );
}

// ── Approved, not yet paid — across all days ──────────────────────────────────

function ApprovedTab() {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api.get('/finance/daily-payments/approved-lines').then(r => setRows(r.data)).catch(e => setError(errText(e, 'Could not load approved payments')));
  }, []);
  const total = useMemo(() => (rows || []).reduce((s, r) => s + Number(r.remaining), 0), [rows]);
  if (error) return <div className="dpr-error"><AlertTriangle size={15} /> {error}</div>;
  if (!rows) return <div className="dpr-empty">Loading…</div>;
  if (!rows.length) return <div className="dpr-empty"><CheckCircle size={30} /><h3>Nothing approved is waiting to be paid</h3></div>;
  return (
    <section className="dpr-section">
      <div className="dpr-callout"><IndianRupee size={15} /> {rows.length} approved payment{rows.length === 1 ? '' : 's'} · {fmtFull(total)} still to pay. Pay each from the screen shown — that screen checks this approval.</div>
      <div className="dpr-table-wrap">
        <table className="dpr-table">
          <thead><tr><th>Type</th><th>Payee</th><th>Reference</th><th>Due</th><th className="num">Approved</th><th className="num">Left to pay</th><th>Pay from</th></tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.id}>
                <td><span className="dpr-type">{r.type_label}</span></td>
                <td className="dpr-strong">{r.payee_name}</td>
                <td>{r.reference || '—'}</td>
                <td>{fmtDate(r.due_date)}</td>
                <td className="num">{fmtFull(r.approved_amount)}</td>
                <td className="num dpr-strong">{fmtFull(r.remaining)}</td>
                <td className="dpr-muted">{PAY_FROM[r.source_type] || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ── History ─────────────────────────────────────────────────────────────────

function HistoryTab({ onOpen }) {
  const [rows, setRows] = useState(null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    setRows(null);
    api.get('/finance/daily-payments', { params: status ? { status } : {} })
      .then(r => setRows(r.data)).catch(e => setError(errText(e, 'Could not load the history')));
  }, [status]);
  return (
    <section className="dpr-section">
      <div className="dpr-toolbar">
        <select value={status} onChange={e => setStatus(e.target.value)} aria-label="Status">
          <option value="">All requests</option>
          <option value="submitted">Awaiting approval</option>
          <option value="decided">Decided</option>
          <option value="draft">Not sent</option>
        </select>
      </div>
      {error && <div className="dpr-error"><AlertTriangle size={15} /> {error}</div>}
      {!rows && !error && <div className="dpr-empty">Loading…</div>}
      {rows && !rows.length && <div className="dpr-empty"><Clock size={30} /><h3>No payment requests yet</h3></div>}
      {rows && rows.length > 0 && (
        <div className="dpr-table-wrap">
          <table className="dpr-table dpr-table--click">
            <thead><tr><th>Day</th><th>Request</th><th>Status</th><th className="num">Payments</th><th className="num">Requested</th><th className="num">Approved</th><th className="num">Rejected</th><th className="num">Paid</th><th>Prepared by</th></tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id} role="button" tabIndex={0} onClick={() => onOpen(r)} onKeyDown={e => { if (e.key === 'Enter') onOpen(r); }}>
                  <td className="dpr-strong">{fmtDate(r.request_date)}</td>
                  <td>{r.request_number}</td>
                  <td><Pill tone={REQ_STATUS[r.status]?.tone}>{REQ_STATUS[r.status]?.label}</Pill>
                    {r.draft_count > 0 && <span className="dpr-muted"> · {r.draft_count} not sent</span>}</td>
                  <td className="num">{r.line_count}</td>
                  <td className="num">{fmtFull(r.requested)}</td>
                  <td className="num">{fmtFull(r.approved)}</td>
                  <td className="num">{fmtFull(r.rejected)}</td>
                  <td className="num">{fmtFull(r.paid)}</td>
                  <td>{r.created_by_name || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
