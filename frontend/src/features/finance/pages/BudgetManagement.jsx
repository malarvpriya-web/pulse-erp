/**
 * Budget Management — rebuilt 1 Dec 26 after the page audit.
 *
 * Tabs
 *   Budgets            every budget of the year: proposals (draft / submitted /
 *                      rejected) and approved ones. Click a row to open it;
 *                      create, edit line items, submit, approve, revise, clone.
 *   Budget vs Actual   approved budgets against the posted ledger, by
 *                      department and by expense account, with open POs.
 *   Forecast           where each department ends the year at its recent pace.
 *
 * Removed: "vs Actuals" + "Variance Analysis" were the same comparison twice
 * (now one tab that drills down); "Cash Flow Projection" treated the budget as
 * money coming in — the real cash position is in Financial Reports → Cash Flow
 * and the bank balances on the Finance Dashboard.
 *
 * Figures: GET /budgets (backend/src/modules/finance/services/budgetFigures.service.js).
 * What each user may do comes back on each row (`allowed`) — the page never
 * guesses from a role name.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  IndianRupee, Plus, RefreshCw, Download, Wallet, Receipt, ShoppingCart, PiggyBank, AlertTriangle, Trash2, ExternalLink,
} from 'lucide-react';
import api from '@/services/api/client';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import { PageHero, PageShell, StatBand, Stat, RecordDialog, rowOpen } from '@/components/pulse-ui';

const TABS = ['Budgets', 'Budget vs Actual', 'Forecast'];
const STATUS = {
  draft:      { bg: '#f3f4f6', color: '#4b5563', label: 'Draft' },
  submitted:  { bg: '#f5f3ff', color: '#6B3FDB', label: 'Waiting approval' },
  approved:   { bg: '#dcfce7', color: '#15803d', label: 'Approved' },
  rejected:   { bg: '#fee2e2', color: '#b91c1c', label: 'Rejected' },
  closed:     { bg: '#e5e7eb', color: '#374151', label: 'Closed' },
  superseded: { bg: '#f3f4f6', color: '#9ca3af', label: 'Replaced' },
};
const HEALTH = { over: '#dc2626', warning: '#b45309', ok: '#15803d', none: '#9ca3af' };
const MONTHS = ['Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar'];

const inr = (v) => {
  const n = Number(v) || 0, a = Math.abs(n), s = n < 0 ? '-' : '';
  if (a >= 1e7) return `${s}₹${(a / 1e7).toFixed(2)} Cr`;
  if (a >= 1e5) return `${s}₹${(a / 1e5).toFixed(2)} L`;
  return `${s}₹${Math.round(a).toLocaleString('en-IN')}`;
};
const inrFull = (v) => `₹${(Number(v) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const pctTxt = (v) => (v == null ? '—' : `${Math.round(v)}%`);
const fmtD = (v) => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
};
const errText = (e, fallback) => e?.response?.data?.error || fallback;
const fyShort = (fy) => (/^\d{4}-\d{4}$/.test(fy || '') ? `${fy.slice(0, 4)}-${fy.slice(7)}` : fy);
const fyOfLabel = (fy) => {
  const s = Number(String(fy || '').slice(0, 4));
  return { from: `${s}-04-01`, to: `${s + 1}-03-31` };
};

function downloadCsv(name, rows) {
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const blob = new Blob([rows.map(r => r.map(esc).join(',')).join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function Badge({ status }) {
  const s = STATUS[String(status || '').toLowerCase()] || { bg: '#f3f4f6', color: '#6b7280', label: status || '—' };
  return <span style={{ background: s.bg, color: s.color, borderRadius: 999, fontSize: 11.5, fontWeight: 700, padding: '3px 9px', whiteSpace: 'nowrap' }}>{s.label}</span>;
}

function UsedBar({ pct, health }) {
  const color = HEALTH[health] || HEALTH.ok;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 140 }}>
      <div style={{ flex: 1, height: 7, borderRadius: 999, background: '#ede9fe', overflow: 'hidden' }}>
        <div style={{ width: `${Math.min(Number(pct) || 0, 100)}%`, height: '100%', background: color }} />
      </div>
      <span style={{ fontSize: 12, fontWeight: 700, color, minWidth: 38, textAlign: 'right' }}>{pctTxt(pct)}</span>
    </div>
  );
}

function Notice({ tone = 'info', children }) {
  const t = { success: ['#f0fdf4', '#bbf7d0', '#15803d'], error: ['#fef2f2', '#fecaca', '#b91c1c'], warn: ['#fffbeb', '#fde68a', '#92400e'], info: ['#f5f3ff', '#e9e4ff', '#5b21b6'] }[tone];
  return <div style={{ marginBottom: 12, border: `1px solid ${t[1]}`, background: t[0], color: t[2], borderRadius: 10, padding: '10px 12px', fontSize: 13, lineHeight: 1.45 }}>{children}</div>;
}

// ── Small reason prompt (reject / revise) ───────────────────────────────────
function ReasonDialog({ title, label, confirmLabel, danger, onConfirm, onClose, busy }) {
  const [text, setText] = useState('');
  return (
    <RecordDialog title={title} onClose={onClose} width={460}
      actions={<>
        <button className="pulse-btn-secondary" onClick={onClose}>Cancel</button>
        <button className="pulse-btn-primary" disabled={!text.trim() || busy} onClick={() => onConfirm(text.trim())}
          style={danger ? { background: '#dc2626', borderColor: '#dc2626' } : undefined}>{busy ? 'Saving…' : confirmLabel}</button>
      </>}>
      <label style={lbl}>{label}</label>
      <textarea autoFocus rows={3} value={text} onChange={e => setText(e.target.value)} style={{ ...inp, resize: 'vertical' }} />
    </RecordDialog>
  );
}

// ── Create / edit form ───────────────────────────────────────────────────────
function BudgetForm({ initial, meta, departments, defaultFy, onClose, onSaved }) {
  const isEdit = !!initial?.id;
  const [f, setF] = useState(() => ({
    name: initial?.name || '',
    financial_year: initial?.financial_year || defaultFy,
    department: initial?.department || '',
    alert_pct: String(initial?.alert_pct ?? 90),
    notes: initial?.notes || '',
    total_amount: initial?.total_amount != null ? String(initial.total_amount) : '',
    lines: (initial?.lines || []).map(l => ({
      account_id: l.account_id || '', description: l.description || '',
      q1: String(Number(l.q1_amount) || 0), q2: String(Number(l.q2_amount) || 0), q3: String(Number(l.q3_amount) || 0), q4: String(Number(l.q4_amount) || 0),
    })),
  }));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const setLine = (i, k, v) => setF(p => ({ ...p, lines: p.lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)) }));
  const addLine = () => setF(p => ({ ...p, lines: [...p.lines, { account_id: '', description: '', q1: '0', q2: '0', q3: '0', q4: '0' }] }));
  const delLine = (i) => setF(p => ({ ...p, lines: p.lines.filter((_, j) => j !== i) }));
  const lineTotal = (l) => ['q1', 'q2', 'q3', 'q4'].reduce((s, k) => s + (Number(l[k]) || 0), 0);
  const total = f.lines.length ? f.lines.reduce((s, l) => s + lineTotal(l), 0) : Number(f.total_amount) || 0;
  const hasCc = !f.department || (meta?.departments_with_cost_centres || []).some(d => d.toLowerCase() === f.department.toLowerCase());
  const usedAccounts = new Set(f.lines.map(l => l.account_id).filter(Boolean));

  async function save() {
    setErr('');
    if (!f.department) return setErr('Pick a department.');
    if (f.lines.some(l => !l.account_id)) return setErr('Every line needs an expense account.');
    setSaving(true);
    const body = {
      name: f.name, financial_year: f.financial_year, department: f.department, notes: f.notes,
      alert_pct: Number(f.alert_pct), lines: f.lines.map(l => ({ ...l, q1: Number(l.q1) || 0, q2: Number(l.q2) || 0, q3: Number(l.q3) || 0, q4: Number(l.q4) || 0 })),
      total_amount: f.lines.length ? undefined : Number(f.total_amount) || 0,
    };
    try {
      const r = isEdit ? await api.put(`/budgets/${initial.id}`, body) : await api.post('/budgets', body);
      onSaved(r.data, isEdit ? 'Budget saved.' : 'Budget created as a draft. Submit it for approval when it is ready.');
    } catch (e) {
      setErr(errText(e, 'Could not save the budget.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <RecordDialog title={isEdit ? `Edit budget${initial.revision_no ? ` — revision ${initial.revision_no}` : ''}` : 'New budget'}
      subtitle="One budget per department per financial year. Split it into expense-account lines to track each account."
      onClose={onClose} width={900}
      actions={<>
        <span style={{ marginRight: 'auto', fontSize: 13, color: '#374151' }}>Total: <strong>{inrFull(total)}</strong></span>
        <button className="pulse-btn-secondary" onClick={onClose}>Cancel</button>
        <button className="pulse-btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : isEdit ? 'Save changes' : 'Create draft'}</button>
      </>}>
      {err && <Notice tone="error">{err}</Notice>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
        <div>
          <label style={lbl}>Department *</label>
          <select value={f.department} onChange={e => set('department', e.target.value)} style={inp} disabled={isEdit && !!initial.revision_of}>
            <option value="">Select department…</option>
            {departments.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        </div>
        <div>
          <label style={lbl}>Financial year *</label>
          <select value={f.financial_year} onChange={e => set('financial_year', e.target.value)} style={inp} disabled={isEdit}>
            {(meta?.fy_options || [defaultFy]).map(fy => <option key={fy} value={fy}>{fyShort(fy)}</option>)}
          </select>
        </div>
        <div>
          <label style={lbl}>Budget name</label>
          <input value={f.name} onChange={e => set('name', e.target.value)} style={inp} placeholder={f.department ? `${f.department} FY ${fyShort(f.financial_year)}` : 'e.g. Production FY 2026-27'} />
        </div>
        <div>
          <label style={lbl}>Alert Finance at (% used)</label>
          <input type="number" min="1" max="100" value={f.alert_pct} onChange={e => set('alert_pct', e.target.value)} style={inp} />
        </div>
      </div>
      {!hasCc && (
        <Notice tone="warn">
          <strong>{f.department}</strong> has no cost centre yet, so no spend can be matched to this budget.
          Add one under Accounting → Cost Centres with this department, and tag vouchers and bills with it.
        </Notice>
      )}

      <div style={{ marginTop: 16, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: '#1f2937' }}>Line items <span style={{ fontWeight: 400, color: '#6b7280' }}>(optional — by expense account, per quarter)</span></div>
        <button className="pulse-btn-secondary" onClick={addLine}><Plus size={13} /> Add line</button>
      </div>
      {f.lines.length === 0 ? (
        <div style={{ marginTop: 10, maxWidth: 260 }}>
          <label style={lbl}>Total amount (₹) *</label>
          <input type="number" min="0" value={f.total_amount} onChange={e => set('total_amount', e.target.value)} style={inp} placeholder="0" />
          <div style={{ fontSize: 11.5, color: '#6b7280', marginTop: 4 }}>Without lines the budget is spread evenly over 12 months.</div>
        </div>
      ) : (
        <div style={{ overflowX: 'auto', marginTop: 10 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 760 }}>
            <thead><tr style={{ background: '#f9f8ff' }}>
              {['Expense account', 'Description', 'Q1 Apr–Jun', 'Q2 Jul–Sep', 'Q3 Oct–Dec', 'Q4 Jan–Mar', 'Year', ''].map(h => <th key={h} style={thS}>{h}</th>)}
            </tr></thead>
            <tbody>
              {f.lines.map((l, i) => (
                <tr key={i} style={{ borderTop: '1px solid #f3f4f6' }}>
                  <td style={{ padding: 4, minWidth: 200 }}>
                    <select value={l.account_id} onChange={e => setLine(i, 'account_id', e.target.value)} style={inp}>
                      <option value="">Select account…</option>
                      {(meta?.accounts || []).map(a => (
                        <option key={a.id} value={a.id} disabled={usedAccounts.has(a.id) && a.id !== l.account_id}>{a.code} · {a.name}</option>
                      ))}
                    </select>
                  </td>
                  <td style={{ padding: 4 }}><input value={l.description} onChange={e => setLine(i, 'description', e.target.value)} style={inp} placeholder="Optional" /></td>
                  {['q1', 'q2', 'q3', 'q4'].map(k => (
                    <td key={k} style={{ padding: 4, width: 110 }}><input type="number" min="0" value={l[k]} onChange={e => setLine(i, k, e.target.value)} style={{ ...inp, textAlign: 'right' }} /></td>
                  ))}
                  <td style={{ padding: '4px 8px', textAlign: 'right', fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap' }}>{inr(lineTotal(l))}</td>
                  <td style={{ padding: 4 }}><button onClick={() => delLine(i)} title="Remove line" style={iconBtn}><Trash2 size={14} /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ fontSize: 11.5, color: '#6b7280', marginTop: 4 }}>The budget total is the sum of the lines.</div>
        </div>
      )}
      <div style={{ marginTop: 14 }}>
        <label style={lbl}>Notes</label>
        <textarea rows={2} value={f.notes} onChange={e => set('notes', e.target.value)} style={{ ...inp, resize: 'vertical' }} placeholder="Assumptions, what this budget covers…" />
      </div>
    </RecordDialog>
  );
}

// ── One budget, opened ───────────────────────────────────────────────────────
function BudgetDetail({ id, readOnly, onClose, onChanged, onEdit, openLedger, openPo, openBudget }) {
  const [b, setB] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [prompt, setPrompt] = useState(null);   // 'reject' | 'revise'
  const [confirmDel, setConfirmDel] = useState(false);

  const load = useCallback(() => {
    api.get(`/budgets/${id}`).then(r => setB(r.data)).catch(e => setErr(errText(e, 'Could not load the budget.')));
  }, [id]);
  useEffect(() => { load(); }, [load]);

  async function act(path, body, msg) {
    setBusy(true); setErr('');
    try {
      const r = await api.post(`/budgets/${id}/${path}`, body || {});
      setPrompt(null);
      onChanged(msg);
      if (path === 'revise' || path === 'clone') { openBudget(r.data.id); return; }
      load();
    } catch (e) { setErr(errText(e, 'That did not work.')); }
    finally { setBusy(false); }
  }
  async function del() {
    setConfirmDel(false);
    try { await api.delete(`/budgets/${id}`); onChanged('Budget deleted.'); onClose(); }
    catch (e) { setErr(errText(e, 'Could not delete.')); }
  }

  if (!b) return <RecordDialog title="Budget" onClose={onClose}>{err ? <Notice tone="error">{err}</Notice> : <div style={{ color: '#6b7280', fontSize: 13 }}>Loading…</div>}</RecordDialog>;
  const a = (!readOnly && b.allowed) || {};
  const fy = fyOfLabel(b.financial_year);
  const actions = (
    <>
      {a.delete && <button className="pulse-btn-secondary" style={{ color: '#b91c1c', marginRight: 'auto' }} onClick={() => setConfirmDel(true)}>Delete</button>}
      {a.edit && <button className="pulse-btn-secondary" onClick={() => onEdit(b)}>Edit</button>}
      {a.submit && <button className="pulse-btn-primary" disabled={busy} onClick={() => act('submit', null, 'Submitted for approval. Finance approvers have been notified.')}>Submit for approval</button>}
      {a.reject && <button className="pulse-btn-secondary" style={{ color: '#b91c1c' }} onClick={() => setPrompt('reject')}>Reject</button>}
      {a.approve && <button className="pulse-btn-primary" disabled={busy} onClick={() => act('approve', null, 'Budget approved — it now counts against the department’s spend.')}>Approve</button>}
      {a.revise && <button className="pulse-btn-secondary" onClick={() => setPrompt('revise')}>Revise</button>}
      {a.close && <button className="pulse-btn-secondary" disabled={busy} onClick={() => act('close', null, 'Budget closed.')}>Close year</button>}
      {a.clone && <button className="pulse-btn-secondary" disabled={busy} onClick={() => act('clone', null, 'Copied into next year as a draft.')}>Copy to next FY</button>}
      <button className="pulse-btn-secondary" onClick={onClose}>Close</button>
    </>
  );

  return (
    <>
      <RecordDialog width={980} onClose={onClose} badge={<Badge status={b.status} />}
        title={b.name}
        subtitle={`${b.department} · FY ${fyShort(b.financial_year)}${b.revision_no ? ` · revision ${b.revision_no}` : ''} · figures as of ${fmtD(b.as_of)}`}
        fields={[]}
        actions={actions}>
        {err && <Notice tone="error">{err}</Notice>}
        {b.allowed?.self_blocked && !readOnly && <Notice tone="info">You drafted or submitted this budget, so another approver has to decide it.</Notice>}
        {b.status === 'rejected' && b.rejection_reason && <Notice tone="error"><strong>Rejected:</strong> {b.rejection_reason} — edit it and submit again.</Notice>}
        {!b.counted && b.status !== 'superseded' && <Notice tone="info">This is a proposal: it does not count anywhere until it is approved.</Notice>}
        {b.cost_centre_count === 0 && <Notice tone="warn">{b.department} has no cost centre, so no spend can be matched to it yet. Add one under Accounting → Cost Centres.</Notice>}

        <StatBand cols={5}>
          <Stat icon={Wallet} label="Budget" value={inr(b.total_amount)} sub={`${inr(b.budget_to_date)} due by now`} />
          <Stat icon={Receipt} label="Spent (ledger)" value={inr(b.actual)} tone="info" />
          <Stat icon={ShoppingCart} label="Open POs" value={inr(b.committed)} sub={`${b.committed_pos?.length || 0} order(s)`} tone="warning" />
          <Stat icon={PiggyBank} label="Available" value={inr(b.available)} tone={b.available < 0 ? 'danger' : 'success'} />
          <Stat icon={AlertTriangle} label="Year-end forecast" value={inr(b.forecast?.year_end)} sub={b.forecast?.variance < 0 ? `${inr(-b.forecast.variance)} over` : `${inr(b.forecast?.variance)} under`} tone={b.forecast?.variance < 0 ? 'danger' : 'primary'} />
        </StatBand>

        <div style={secTitle}>Line items</div>
        {b.lines?.length ? (
          <div style={{ overflowX: 'auto' }}>
            <table style={tbl}>
              <thead><tr style={{ background: '#f9f8ff' }}>{['Account', 'Q1', 'Q2', 'Q3', 'Q4', 'Budget', 'Spent', 'Left', 'Used'].map(h => <th key={h} style={thS}>{h}</th>)}</tr></thead>
              <tbody>
                {b.lines.map(l => (
                  <tr key={l.id} style={trS}>
                    <td style={tdS}>
                      <div style={{ fontWeight: 600 }}>{l.account_code} · {l.account_name}</div>
                      {l.description && <div style={{ fontSize: 11.5, color: '#6b7280' }}>{l.description}</div>}
                    </td>
                    {[l.q1_amount, l.q2_amount, l.q3_amount, l.q4_amount].map((q, i) => <td key={i} style={tdR}>{inr(q)}</td>)}
                    <td style={{ ...tdR, fontWeight: 600 }}>{inr(l.budget_amount)}</td>
                    <td style={tdR}>{l.account_id ? <button style={linkBtn} onClick={() => openLedger(l.account_id, fy.from, fy.to)}>{inr(l.actual)}</button> : inr(l.actual)}</td>
                    <td style={{ ...tdR, color: l.variance < 0 ? '#b91c1c' : '#15803d', fontWeight: 600 }}>{inr(l.variance)}</td>
                    <td style={tdS}><UsedBar pct={l.used_pct} health={l.used_pct > 100 ? 'over' : 'ok'} /></td>
                  </tr>
                ))}
                {b.other_accounts_actual ? (
                  <tr style={trS}><td style={{ ...tdS, color: '#6b7280' }} colSpan={6}>Spent on accounts not in the lines</td><td style={tdR}>{inr(b.other_accounts_actual)}</td><td style={tdS} colSpan={2} /></tr>
                ) : null}
              </tbody>
            </table>
          </div>
        ) : <div style={muted}>No line items — the whole budget is one amount, spread evenly over the year.</div>}

        <div style={secTitle}>Spend by month (posted ledger)</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(12, minmax(54px, 1fr))', gap: 4, overflowX: 'auto' }}>
          {(b.monthly || []).map((m, i) => (
            <div key={m.month} style={{ textAlign: 'center', fontSize: 11 }}>
              <div style={{ color: '#6b7280' }}>{MONTHS[i]}</div>
              <div style={{ fontWeight: 600, color: m.actual ? '#111827' : '#d1d5db' }}>{m.actual ? inr(m.actual) : '—'}</div>
            </div>
          ))}
        </div>

        {b.committed_pos?.length > 0 && (<>
          <div style={secTitle}>Open purchase orders (not yet billed)</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {b.committed_pos.map(p => <button key={p.id} style={chip} onClick={() => openPo(p.po_number)}>{p.po_number || `PO #${p.id}`} · {inr(p.open_amount)}</button>)}
          </div>
        </>)}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16 }}>
          <div>
            <div style={secTitle}>History</div>
            {(b.history || []).map((h, i) => (
              <div key={i} style={{ fontSize: 12.5, padding: '5px 0', borderBottom: '1px solid #f3f4f6' }}>
                <strong>{h.what}</strong>{h.by ? ` — ${h.by}` : ''} <span style={{ color: '#9ca3af' }}>{fmtD(h.at)}</span>
                {h.note && <div style={{ color: '#6b7280' }}>{h.note}</div>}
              </div>
            ))}
            {b.notes && <div style={{ fontSize: 12.5, color: '#4b5563', marginTop: 8, whiteSpace: 'pre-wrap' }}><strong>Notes:</strong> {b.notes}</div>}
          </div>
          {b.versions?.length > 1 && (
            <div>
              <div style={secTitle}>Versions of this budget</div>
              {b.versions.map(v => (
                <div key={v.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, padding: '5px 0', borderBottom: '1px solid #f3f4f6' }}>
                  <button style={linkBtn} onClick={() => openBudget(v.id)} disabled={v.id === b.id}>{v.revision_no ? `Revision ${v.revision_no}` : 'Original'}</button>
                  <Badge status={v.status} /><span style={{ marginLeft: 'auto', fontWeight: 600 }}>{inr(v.total_amount)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </RecordDialog>

      {prompt === 'reject' && <ReasonDialog title="Reject budget" label="Why is it being rejected? The person who drafted it will see this." confirmLabel="Reject" danger busy={busy}
        onClose={() => setPrompt(null)} onConfirm={(reason) => act('reject', { reason }, 'Budget rejected — the drafter has been told why.')} />}
      {prompt === 'revise' && <ReasonDialog title="Revise budget" label="Why is it being revised? A new draft version opens; the approved one stays in force until the revision is approved." confirmLabel="Create revision" busy={busy}
        onClose={() => setPrompt(null)} onConfirm={(reason) => act('revise', { revision_reason: reason }, 'Revision created as a draft.')} />}
      <ConfirmDialog open={confirmDel} title="Delete budget" message="Delete this budget? This cannot be undone." confirmLabel="Delete" variant="danger"
        onConfirm={del} onCancel={() => setConfirmDel(false)} />
    </>
  );
}

// ── Page ─────────────────────────────────────────────────────────────────────
export default function BudgetManagement() {
  const { readOnly } = usePageAccess();
  const navigate = useNavigate();
  const [tab, setTab] = useState(0);
  const [meta, setMeta] = useState(null);
  const [departments, setDepartments] = useState([]);
  const [fy, setFy] = useState('');
  const [dept, setDept] = useState('');
  const [status, setStatus] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [notice, setNotice] = useState('');
  const [openId, setOpenId] = useState(null);
  const [form, setForm] = useState(null);      // {} = new, budget = edit
  const [expanded, setExpanded] = useState(() => new Set());

  useEffect(() => {
    let alive = true;
    api.get('/budgets/meta').then(r => { if (!alive) return; setMeta(r.data); setFy(f => f || r.data.current_fy); }).catch(() => {
      const d = new Date(); const s = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
      if (alive) setFy(f => f || `${s}-${s + 1}`);
    });
    api.get('/orgchart/departments').then(r => {
      const raw = r.data?.data || r.data || [];
      const list = Array.isArray(raw) ? raw.map(d => d.department || d.name || d).filter(x => typeof x === 'string' && x.trim()) : [];
      if (alive) setDepartments([...new Set(list)].sort());
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const load = useCallback(async () => {
    if (!fy) return;
    setLoading(true); setLoadErr('');
    try {
      const r = await api.get('/budgets', { params: { financial_year: fy, department: dept || undefined, include: 'all' } });
      setData(r.data);
    } catch (e) {
      setLoadErr(errText(e, 'Could not load budgets.'));
    } finally {
      setLoading(false);
    }
  }, [fy, dept]);
  useEffect(() => { load(); }, [load]);

  const all = useMemo(() => data?.budgets || [], [data]);
  const counted = useMemo(() => all.filter(b => b.counted), [all]);
  const listRows = useMemo(() => all.filter(b => (status ? b.status === status : b.status !== 'superseded')), [all, status]);
  const proposals = all.filter(b => ['draft', 'submitted', 'rejected'].includes(b.status));
  const waiting = all.filter(b => b.status === 'submitted' && b.allowed?.approve).length;
  const canAdd = !readOnly && (data?.permissions?.add ?? meta?.permissions?.add);
  const totals = data?.totals || {};
  const range = fyOfLabel(fy);

  const openLedger = (accountId, from = range.from, to = range.to) => navigate(`/FinanceAccounting?tab=engine&gl=${encodeURIComponent(accountId)}&from=${from}&to=${to}`);
  const openPo = (q) => navigate(`/PurchaseOrders${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  const changed = (msg) => { setNotice(msg); load(); };
  const toggle = (id) => setExpanded(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });

  function exportCsv() {
    const rows = [['Department', 'Budget', 'Status', 'FY', 'Budget (₹)', 'Due to date (₹)', 'Spent (₹)', 'Open POs (₹)', 'Available (₹)', 'Used %', 'Year-end forecast (₹)']];
    for (const b of listRows) rows.push([b.department, b.name, STATUS[b.status]?.label || b.status, b.financial_year, b.total_amount, b.budget_to_date, b.actual, b.committed, b.available, b.used_pct ?? '', b.forecast?.year_end]);
    downloadCsv(`budgets_${fy}.csv`, rows);
  }

  const filters = (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 14, alignItems: 'center' }}>
      <select value={fy} onChange={e => setFy(e.target.value)} style={{ ...inp, width: 130 }} aria-label="Financial year">
        {(meta?.fy_options || (fy ? [fy] : [])).map(o => <option key={o} value={o}>FY {fyShort(o)}</option>)}
      </select>
      <select value={dept} onChange={e => setDept(e.target.value)} style={{ ...inp, width: 190 }} aria-label="Department">
        <option value="">All departments</option>
        {departments.map(d => <option key={d} value={d}>{d}</option>)}
      </select>
      {tab === 0 && (
        <select value={status} onChange={e => setStatus(e.target.value)} style={{ ...inp, width: 170 }} aria-label="Status">
          <option value="">All (except replaced)</option>
          {Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
      )}
      <button className="pulse-btn-secondary" onClick={load}><RefreshCw size={13} /> Refresh</button>
      <button className="pulse-btn-secondary" onClick={exportCsv} disabled={!listRows.length}><Download size={13} /> CSV</button>
      {canAdd && tab === 0 && <button className="pulse-btn-primary" onClick={() => setForm({})}><Plus size={13} /> New budget</button>}
    </div>
  );

  return (
    <PageShell dock={<PageHero icon={IndianRupee} eyebrow="Finance" title="Budget Management"
      subtitle="Department budgets for the year, checked against posted spend and open purchase orders" />}>
      {readOnly && <ReadOnlyBanner />}

      <div style={{ display: 'flex', gap: 6, background: '#fff', border: '1px solid #e9e4ff', borderRadius: 10, padding: 4, width: 'fit-content', marginBottom: 16, flexWrap: 'wrap' }}>
        {TABS.map((t, i) => (
          <button key={t} onClick={() => setTab(i)} style={{ border: 'none', borderRadius: 8, padding: '8px 14px', background: tab === i ? 'var(--color-primary, #6B3FDB)' : 'transparent', color: tab === i ? '#fff' : '#6b7280', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>
            {t}{i === 0 && waiting > 0 ? ` · ${waiting} to approve` : ''}
          </button>
        ))}
      </div>

      {filters}
      {notice && <Notice tone="success">{notice}</Notice>}
      {loadErr && <Notice tone="error">{loadErr}</Notice>}

      <StatBand cols={5}>
        <Stat icon={Wallet} label="Approved budget" value={inr(totals.budget)} sub={`${counted.length} department${counted.length === 1 ? '' : 's'} · ${inr(totals.budget_to_date)} due by now`} loading={loading && !data} />
        <Stat icon={Receipt} label="Spent (ledger)" value={inr(totals.actual)} tone="info" loading={loading && !data} />
        <Stat icon={ShoppingCart} label="Open POs" value={inr(totals.committed)} tone="warning" loading={loading && !data} />
        <Stat icon={PiggyBank} label="Available" value={inr(totals.available)} sub={pctTxt(totals.used_pct) + ' used'} tone={totals.available < 0 ? 'danger' : 'success'} loading={loading && !data} />
        <Stat icon={AlertTriangle} label="Over / near budget" value={`${totals.over_count || 0} / ${totals.warning_count || 0}`} tone={totals.over_count ? 'danger' : 'primary'} onClick={() => setTab(1)} loading={loading && !data} />
      </StatBand>

      {data?.unallocated > 0.5 && (
        <Notice tone="warn">
          {inr(data.unallocated)} of expense posted in FY {fyShort(fy)} has no cost centre, so no budget can see it.
          Tag cost centres on vouchers and bills (Accounting → Cost Centres maps each one to a department).
        </Notice>
      )}
      {data?.unbudgeted?.length > 0 && (
        <Notice tone="warn">Spending with no approved budget: {data.unbudgeted.map(u => `${u.department} ${inr(u.actual)}`).join(' · ')}.</Notice>
      )}

      {/* ── Budgets ─────────────────────────────────────────────────────── */}
      {tab === 0 && (
        <div style={card}>
          <div style={{ overflowX: 'auto' }}>
            <table style={tbl}>
              <thead><tr style={{ background: '#f5f3ff' }}>
                {['Department', 'Budget', 'Status', 'Amount', 'Spent', 'Open POs', 'Available', 'Used'].map(h => <th key={h} style={thS}>{h}</th>)}
              </tr></thead>
              <tbody>
                {loading && !data ? <tr><td colSpan={8} style={emptyTd}>Loading budgets…</td></tr>
                  : listRows.length === 0 ? (
                    <tr><td colSpan={8} style={emptyTd}>
                      <div style={{ fontWeight: 600, color: '#374151', marginBottom: 6 }}>{status || dept ? 'No budgets match these filters.' : `No budgets for FY ${fyShort(fy)} yet.`}</div>
                      {canAdd && !status && <button className="pulse-btn-primary" onClick={() => setForm({})}><Plus size={13} /> New budget</button>}
                    </td></tr>
                  ) : listRows.map(b => (
                    <tr key={b.id} {...rowOpen(() => setOpenId(b.id))} style={{ ...trS, cursor: 'pointer' }}>
                      <td style={{ ...tdS, fontWeight: 600 }}>{b.department}</td>
                      <td style={tdS}>
                        <div>{b.name}</div>
                        {b.revision_no > 0 && <div style={{ fontSize: 11, color: '#6d28d9' }}>Revision {b.revision_no}</div>}
                      </td>
                      <td style={tdS}><Badge status={b.status} />{b.allowed?.approve && !readOnly && <div style={{ fontSize: 11, color: '#6B3FDB', marginTop: 3 }}>Needs your approval</div>}</td>
                      <td style={{ ...tdR, fontWeight: 600 }}>{inr(b.total_amount)}</td>
                      <td style={tdR}>{b.counted ? inr(b.actual) : '—'}</td>
                      <td style={tdR}>{b.counted ? inr(b.committed) : '—'}</td>
                      <td style={{ ...tdR, color: b.counted && b.available < 0 ? '#b91c1c' : undefined }}>{b.counted ? inr(b.available) : '—'}</td>
                      <td style={tdS}>{b.counted ? <UsedBar pct={b.used_pct} health={b.health} /> : <span style={muted}>Proposal</span>}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          {proposals.length > 0 && <div style={{ ...muted, padding: '8px 12px' }}>Drafts, submitted and rejected budgets are proposals — they don't count in any total until approved.</div>}
        </div>
      )}

      {/* ── Budget vs Actual ────────────────────────────────────────────── */}
      {tab === 1 && (
        <div style={card}>
          <div style={{ overflowX: 'auto' }}>
            <table style={tbl}>
              <thead><tr style={{ background: '#f5f3ff' }}>
                {['Department / account', 'Budget', 'Due by now', 'Spent', 'vs due', 'Open POs', 'Available', 'Used'].map(h => <th key={h} style={thS}>{h}</th>)}
              </tr></thead>
              <tbody>
                {counted.length === 0 ? <tr><td colSpan={8} style={emptyTd}>No approved budgets for FY {fyShort(fy)}. Approve one on the Budgets tab to compare it with spend.</td></tr>
                  : counted.map(b => {
                    const open = expanded.has(b.id);
                    const ahead = b.actual - b.budget_to_date;
                    return (
                      <React.Fragment key={b.id}>
                        <tr style={{ ...trS, background: '#fff' }}>
                          <td style={{ ...tdS, fontWeight: 700 }}>
                            <button style={linkBtn} onClick={() => toggle(b.id)} aria-expanded={open}>{open ? '▾' : '▸'} {b.department}</button>
                            <button style={{ ...linkBtn, marginLeft: 8, fontWeight: 400, fontSize: 11.5 }} onClick={() => setOpenId(b.id)}>open</button>
                          </td>
                          <td style={{ ...tdR, fontWeight: 600 }}>{inr(b.total_amount)}</td>
                          <td style={tdR}>{inr(b.budget_to_date)}</td>
                          <td style={tdR}>{inr(b.actual)}</td>
                          <td style={{ ...tdR, color: ahead > 0 ? '#b91c1c' : '#15803d', fontWeight: 600 }} title="Spent minus what the budget expected by now">{ahead > 0 ? `+${inr(ahead)}` : inr(ahead)}</td>
                          <td style={tdR}>{inr(b.committed)}</td>
                          <td style={{ ...tdR, color: b.available < 0 ? '#b91c1c' : undefined, fontWeight: 600 }}>{inr(b.available)}</td>
                          <td style={tdS}><UsedBar pct={b.used_pct} health={b.health} /></td>
                        </tr>
                        {open && (b.lines.length ? b.lines : []).map(l => (
                          <tr key={`l${l.id}`} style={{ ...trS, background: '#fcfcff' }}>
                            <td style={{ ...tdS, paddingLeft: 30 }}>{l.account_code} · {l.account_name}</td>
                            <td style={tdR}>{inr(l.budget_amount)}</td>
                            <td style={tdR}>—</td>
                            <td style={tdR}>{l.account_id ? <button style={linkBtn} onClick={() => openLedger(l.account_id)}>{inr(l.actual)} <ExternalLink size={10} /></button> : inr(l.actual)}</td>
                            <td style={tdR}>—</td><td style={tdR}>—</td>
                            <td style={{ ...tdR, color: l.variance < 0 ? '#b91c1c' : undefined }}>{inr(l.variance)}</td>
                            <td style={tdS}><UsedBar pct={l.used_pct} health={l.used_pct > 100 ? 'over' : 'ok'} /></td>
                          </tr>
                        ))}
                        {open && b.lines.length > 0 && b.other_accounts_actual ? (
                          <tr style={{ ...trS, background: '#fcfcff' }}><td style={{ ...tdS, paddingLeft: 30, color: '#6b7280' }}>Other accounts (no line)</td><td style={tdR}>—</td><td style={tdR}>—</td><td style={tdR}>{inr(b.other_accounts_actual)}</td><td colSpan={4} /></tr>
                        ) : null}
                        {open && !b.lines.length && <tr style={{ ...trS, background: '#fcfcff' }}><td colSpan={8} style={{ ...tdS, paddingLeft: 30, color: '#6b7280' }}>No line items — open the budget and add expense-account lines to see spend by account.</td></tr>}
                      </React.Fragment>
                    );
                  })}
                {counted.length > 0 && (
                  <tr style={{ borderTop: '2px solid #e9e4ff', background: '#f9f8ff' }}>
                    <td style={{ ...tdS, fontWeight: 700 }}>Total</td>
                    <td style={{ ...tdR, fontWeight: 700 }}>{inr(totals.budget)}</td>
                    <td style={{ ...tdR, fontWeight: 700 }}>{inr(totals.budget_to_date)}</td>
                    <td style={{ ...tdR, fontWeight: 700 }}>{inr(totals.actual)}</td>
                    <td style={tdR} />
                    <td style={{ ...tdR, fontWeight: 700 }}>{inr(totals.committed)}</td>
                    <td style={{ ...tdR, fontWeight: 700 }}>{inr(totals.available)}</td>
                    <td style={tdS}><UsedBar pct={totals.used_pct} health={totals.used_pct > 100 ? 'over' : 'ok'} /></td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <div style={{ ...muted, padding: '8px 12px' }}>
            Spent = posted ledger expense on the department's cost centres (click an amount to open the General Ledger). Open POs = approved orders not yet billed, before GST.
            "Due by now" follows the line items' quarters, or an even monthly split.
          </div>
        </div>
      )}

      {/* ── Forecast ────────────────────────────────────────────────────── */}
      {tab === 2 && (
        <>
          <div style={card}>
            <div style={{ overflowX: 'auto' }}>
              <table style={tbl}>
                <thead><tr style={{ background: '#f5f3ff' }}>
                  {['Department', 'Budget', 'Spent so far', 'Avg / month (last 3)', 'Months left', 'Year-end forecast', 'Open POs', 'Forecast vs budget'].map(h => <th key={h} style={thS}>{h}</th>)}
                </tr></thead>
                <tbody>
                  {counted.length === 0 ? <tr><td colSpan={8} style={emptyTd}>No approved budgets for FY {fyShort(fy)}.</td></tr>
                    : counted.map(b => (
                      <tr key={b.id} {...rowOpen(() => setOpenId(b.id))} style={{ ...trS, cursor: 'pointer' }}>
                        <td style={{ ...tdS, fontWeight: 600 }}>{b.department}</td>
                        <td style={tdR}>{inr(b.total_amount)}</td>
                        <td style={tdR}>{inr(b.actual)}</td>
                        <td style={tdR}>{inr(b.forecast.trend_avg)}</td>
                        <td style={tdR}>{b.forecast.months_left}</td>
                        <td style={{ ...tdR, fontWeight: 600 }}>{inr(b.forecast.year_end)}</td>
                        <td style={tdR}>{inr(b.committed)}</td>
                        <td style={{ ...tdR, fontWeight: 700, color: b.forecast.variance < 0 ? '#b91c1c' : '#15803d' }}>
                          {b.forecast.variance < 0 ? `${inr(-b.forecast.variance)} over` : `${inr(b.forecast.variance)} under`}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </div>
          {counted.length > 0 && (
            <div style={{ ...card, marginTop: 14, padding: 14 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: '#374151', marginBottom: 10 }}>Month by month — all approved budgets</div>
              <MonthlyForecast budgets={counted} elapsed={data?.elapsed_months || 0} />
            </div>
          )}
          <div style={{ ...muted, marginTop: 8 }}>
            Forecast = spent so far + the average of the last 3 complete months × months left. Open POs are added on top when comparing with the budget.
            Figures as of {fmtD(data?.as_of)}.
          </div>
        </>
      )}

      {openId && (
        <BudgetDetail key={openId} id={openId} readOnly={readOnly} onClose={() => setOpenId(null)}
          onChanged={changed} onEdit={(b) => { setOpenId(null); setForm(b); }}
          openLedger={openLedger} openPo={openPo} openBudget={(id) => setOpenId(id)} />
      )}
      {form && (
        <BudgetForm initial={form.id ? form : null} meta={meta} departments={departments} defaultFy={fy}
          onClose={() => setForm(null)}
          onSaved={(saved, msg) => { setForm(null); changed(msg); if (saved?.id) setOpenId(saved.id); }} />
      )}
    </PageShell>
  );
}

function MonthlyForecast({ budgets, elapsed }) {
  const rows = MONTHS.map((m, i) => {
    const actual = budgets.reduce((s, b) => s + (b.monthly?.[i]?.actual || 0), 0);
    const projected = i >= elapsed ? budgets.reduce((s, b) => s + (b.forecast?.trend_avg || 0), 0) : 0;
    const plan = budgets.reduce((s, b) => {
      if (b.lines?.length) return s + b.lines.reduce((a, l) => a + (Number([l.q1_amount, l.q2_amount, l.q3_amount, l.q4_amount][Math.floor(i / 3)]) || 0) / 3, 0);
      return s + (Number(b.total_amount) || 0) / 12;
    }, 0);
    return { m, actual, projected, plan };
  });
  const max = Math.max(1, ...rows.map(r => Math.max(r.actual, r.projected, r.plan)));
  return (
    <div style={{ overflowX: 'auto' }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(12, minmax(58px, 1fr))', gap: 6, alignItems: 'end', height: 150, minWidth: 700 }}>
        {rows.map(r => (
          <div key={r.m} style={{ display: 'flex', gap: 2, alignItems: 'end', height: '100%' }} title={`${r.m}: plan ${inr(r.plan)}, actual ${inr(r.actual)}${r.projected ? `, forecast ${inr(r.projected)}` : ''}`}>
            <div style={{ flex: 1, height: `${(r.plan / max) * 100}%`, background: '#ddd6fe', borderRadius: '3px 3px 0 0' }} />
            <div style={{ flex: 1, height: `${((r.actual || r.projected) / max) * 100}%`, background: r.actual ? '#6B3FDB' : 'repeating-linear-gradient(45deg,#a78bfa,#a78bfa 3px,#ede9fe 3px,#ede9fe 6px)', borderRadius: '3px 3px 0 0' }} />
          </div>
        ))}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(12, minmax(58px, 1fr))', gap: 6, minWidth: 700, fontSize: 11, textAlign: 'center', color: '#6b7280', marginTop: 4 }}>
        {rows.map(r => <div key={r.m}>{r.m}<div style={{ color: '#111827', fontWeight: 600 }}>{inr(r.actual || r.projected)}</div></div>)}
      </div>
      <div style={{ display: 'flex', gap: 14, fontSize: 11.5, color: '#6b7280', marginTop: 8 }}>
        <span><span style={{ ...dot, background: '#ddd6fe' }} /> Plan</span>
        <span><span style={{ ...dot, background: '#6B3FDB' }} /> Spent</span>
        <span><span style={{ ...dot, background: '#a78bfa' }} /> Forecast</span>
      </div>
    </div>
  );
}

const inp = { width: '100%', boxSizing: 'border-box', border: '1px solid #e9e4ff', background: '#fff', borderRadius: 8, padding: '8px 10px', fontSize: 13, color: '#111827', outline: 'none' };
const lbl = { fontSize: 12, color: '#6b7280', fontWeight: 600, marginBottom: 4, display: 'block' };
const card = { background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, overflow: 'hidden' };
const tbl = { width: '100%', borderCollapse: 'collapse' };
const thS = { padding: '9px 12px', fontSize: 12, textAlign: 'left', color: '#374151', fontWeight: 700, whiteSpace: 'nowrap' };
const trS = { borderTop: '1px solid #f3f4f6' };
const tdS = { padding: '9px 12px', fontSize: 13, color: '#111827', verticalAlign: 'middle' };
const tdR = { ...tdS, textAlign: 'right', whiteSpace: 'nowrap' };
const emptyTd = { padding: 32, textAlign: 'center', color: '#6b7280', fontSize: 13 };
const muted = { fontSize: 12, color: '#6b7280' };
const secTitle = { fontSize: 13, fontWeight: 700, color: '#1f2937', margin: '18px 0 8px' };
const linkBtn = { background: 'none', border: 'none', padding: 0, color: 'var(--color-primary, #6B3FDB)', cursor: 'pointer', font: 'inherit', fontWeight: 'inherit' };
const iconBtn = { background: 'none', border: '1px solid #fecaca', color: '#b91c1c', borderRadius: 6, padding: 5, cursor: 'pointer', display: 'inline-flex' };
const chip = { border: '1px solid #e9e4ff', background: '#f5f3ff', color: '#5b21b6', borderRadius: 999, padding: '4px 10px', fontSize: 12, cursor: 'pointer' };
const dot = { display: 'inline-block', width: 10, height: 10, borderRadius: 2, marginRight: 4, verticalAlign: 'middle' };
