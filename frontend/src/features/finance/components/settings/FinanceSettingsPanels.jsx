// Finance → Settings — one list of every Finance setting (rebuilt 2 Dec 26;
// tabs replaced by an expandable list the same day).
//
// Before: five tabs, ~40 inputs, and only two of them (require narration, GST
// rounding) were read by any code. The rest — composition scheme, e-invoice,
// a second GSTIN/PAN/TAN, payroll auto-post and account codes, gateway key
// SECRETS saved in clear JSON, forex / Tally / bank-format switches, asset
// defaults — were saved and ignored, and several contradicted the switches
// that do run things. Meanwhile the settings that DO gate posting lived on six
// other screens, and the loan account mapping (payroll refuses any
// loan-recovery batch without it) had no screen at all.
//
// Now: one row per setting, grouped, each showing its live value. Click the
// row (or its arrow) and the setting opens in place below it; each opened
// setting saves on its own. Deep links: ?open=<id>[,<id>] opens rows;
// the old ?tab=<group> links open every row of that group.
// Masters that are data, not settings (chart of accounts, cost centres,
// budgets, credit limits, forex rates) are the "Related masters" rows — they
// open their own page.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Save, ExternalLink, AlertCircle, CheckCircle2, Search, ShieldCheck, ShieldOff, BookOpen, ChevronRight,
  ChevronsDown, ChevronsUp,
} from 'lucide-react';
import api from '@/services/api/client';
import { useAuth } from '@/context/AuthContext';
import { useToast } from '@/context/ToastContext';
import { canRoleOpenPage } from '@/config/menuCatalog';
import { Card, Note, Badge, errText, fmtDate } from '../tax/taxUi';
import BankLedgerLinks from '../BankLedgerLinks';
import TravelLedgerAccounts from '@/features/travel/components/TravelLedgerAccounts';
import {
  TaxRegistrationsSection, GstReturnsSection, EInvoiceSection, TdsSection, AlertsSection,
} from '../../pages/ComplianceSettings';
import './financeSettings.css';

const ROUNDING = [
  { value: 'round', label: 'Round to nearest paisa' },
  { value: 'floor', label: 'Round down (floor)' },
  { value: 'ceil',  label: 'Round up (ceiling)' },
];

// Changing a Finance setting is its own permission since 2 Dec 26
// (finance_settings): the super admin by default, granted per role in
// "Who can do what in Finance" below. It used to be finance:edit / approve.
const useCanEdit = () => {
  const { role, hasPermission } = useAuth();
  return role === 'super_admin' || (typeof hasPermission === 'function' && hasPermission('finance_settings', 'edit'));
};

/** Settled GET → data | { __error } — one failed source never blanks the page. */
const get = (url) => api.get(url).then(r => r.data).catch(e => ({ __error: errText(e, 'Could not be loaded') }));

// ── Live status of every setting (the badge on each row) ────────────────────

function useSettingsStatus() {
  const [s, setS] = useState(null);
  const load = useCallback(async () => {
    const [fin, tax, ids, pay, loan, travel, dpr] = await Promise.all([
      get('/settings/finance'), get('/settings/tax_compliance'), get('/gst/company-tax-ids'),
      get('/finance/accounting/payment-gl-mapping'), get('/finance/accounting/loan-gl-mapping'),
      get('/travel-audit/gl-mapping'), get('/finance/daily-payments/settings'),
    ]);
    setS({ fin, tax, ids, pay, loan, travel, dpr });
  }, []);
  useEffect(() => { load(); }, [load]);
  return { s, reload: load };
}

const mapState = (m, blocked) => {
  if (!m || m.__error) return { tone: 'muted', text: m?.__error || 'Not available', attention: false };
  if (m.status === 'approved') return { tone: 'success', text: 'Approved', attention: false };
  if (m.status === 'invalid') return { tone: 'danger', text: `Needs attention — ${(m.problems || []).join('; ')}`, attention: true };
  return { tone: 'danger', text: `Not set — ${blocked}`, attention: true };
};

function statusOf(s) {
  const fin = s.fin?.__error ? {} : (s.fin || {});
  const tax = s.tax?.__error ? {} : (s.tax || {});
  const ids = s.ids?.__error ? null : s.ids;
  const missing = ids ? ['gstin', 'pan', 'tan'].filter(k => !ids[k]).map(k => k.toUpperCase()) : [];
  const stateClash = ids?.gstin && ids?.state_code && ids.gstin.slice(0, 2) !== String(ids.state_code).padStart(2, '0');
  return {
    narration: fin.require_narration ? { tone: 'success', text: 'On' } : { tone: 'muted', text: 'Off' },
    rounding: { tone: 'muted', text: ROUNDING.find(r => r.value === (fin.gst_rounding || 'round'))?.label },
    lock: { tone: fin.lock_date ? 'success' : 'muted', text: fin.lock_date ? fmtDate(fin.lock_date) : 'No period closed yet' },
    fy: { tone: 'muted', text: 'April – March' },
    taxids: !ids ? { tone: 'muted', text: s.ids?.__error || 'Not available' }
      : missing.length ? { tone: 'danger', text: `Missing: ${missing.join(', ')}`, attention: true }
      : stateClash ? { tone: 'danger', text: `GSTIN state ${ids.gstin.slice(0, 2)} ≠ company state code ${ids.state_code}`, attention: true }
      : { tone: 'success', text: 'Complete' },
    gstfreq: { tone: 'muted', text: `${tax.gst_filing_frequency || 'Monthly'} · GSTR-1 ${tax.gstr1_due_day ?? 11}th · GSTR-3B ${tax.gstr3b_due_day ?? 20}th` },
    einv: tax.einvoice_enabled ? { tone: 'success', text: 'Applies' } : { tone: 'muted', text: 'Off' },
    tdsday: { tone: 'muted', text: `${tax.tds_payment_due_day ?? 7}th of next month` },
    alerts: { tone: 'muted', text: [tax.alert_gst_due !== false && 'GST', tax.alert_tds_due !== false && 'TDS'].filter(Boolean).join(' + ') || 'Off' },
    paymap: mapState(s.pay, 'supplier payment batches and F&F payouts are refused'),
    loanmap: mapState(s.loan, 'payroll batches that recover a loan cannot be approved'),
    travelmap: mapState(s.travel, 'travel claims and advances cannot be paid'),
    payroll: { tone: 'muted', text: 'Posts automatically on approval' },
    access: { tone: 'muted', text: 'View · add · edit · delete · approve · export, per role' },
    dpr: s.dpr?.__error ? { tone: 'muted', text: s.dpr.__error }
      : s.dpr?.required ? { tone: 'success', text: 'On' } : { tone: 'danger', text: 'Off — payments go out unapproved', attention: true },
  };
}

// ── Accounting bodies ───────────────────────────────────────────────────────

/** One key of the finance blob; the server merges, so saving one key keeps the rest. */
function useFinanceKey(key, fallback, onSaved) {
  const toast = useToast();
  const canEdit = useCanEdit('edit');
  const [saved, setSaved] = useState(undefined);
  const [v, setV] = useState(undefined);
  const [loadErr, setLoadErr] = useState('');
  const [saving, setSaving] = useState(false);
  const norm = useCallback((d) => {
    const x = d?.[key];
    if (typeof fallback === 'boolean') return x === true || x === 'true';
    return x || fallback;
  }, [key, fallback]);
  const load = useCallback(() => api.get('/settings/finance').then(r => { const x = norm(r.data || {}); setV(x); setSaved(x); setLoadErr(''); })
    .catch(e => setLoadErr(errText(e, 'Could not load the saved setting. Saving is disabled so it is not overwritten.'))), [norm]);
  useEffect(() => { load(); }, [load]);
  const save = async () => {
    setSaving(true);
    try { await api.post('/settings/finance', { [key]: v }); await load(); toast.success('Setting saved'); onSaved?.(); }
    catch (e) { toast.error(errText(e, 'Failed to save')); } finally { setSaving(false); }
  };
  return { v, setV, saved, canEdit, loadErr, saving, save, dirty: v !== undefined && v !== saved };
}

function SaveBar({ f }) {
  if (!f.canEdit) return null;
  return (
    <div className="fset-actions">
      <button type="button" className="pulse-btn-secondary" disabled={!f.dirty || f.saving} onClick={() => f.setV(f.saved)}>Discard changes</button>
      <button type="button" className="pulse-btn-primary" disabled={!f.dirty || f.saving || !!f.loadErr} onClick={f.save}><Save size={14} /> {f.saving ? 'Saving…' : 'Save'}</button>
    </div>
  );
}

function NarrationBody({ onSaved }) {
  const f = useFinanceKey('require_narration', false, onSaved);
  return (
    <>
      {f.loadErr && <Note tone="danger" icon={AlertCircle}>{f.loadErr}</Note>}
      {!f.canEdit && <Note>You can view this setting. Only the super admin changes Finance settings, or a role they allow under "Who can do what in Finance".</Note>}
      {f.v !== undefined && <>
        <label className="tax-toggle">
          <input type="checkbox" disabled={!f.canEdit} checked={f.v} onChange={e => f.setV(e.target.checked)} />
          Require a narration on every journal line
        </label>
        <div className="tax-card-sub" style={{ marginTop: 4, marginLeft: 24 }}>Applies to vouchers entered or edited in Accounting → Journal. A voucher with a blank line narration is refused on save — new and edited drafts alike. System postings (invoices, bills, payroll) write their own narration.</div>
        <SaveBar f={f} />
      </>}
    </>
  );
}

function RoundingBody({ onSaved }) {
  const f = useFinanceKey('gst_rounding', 'round', onSaved);
  return (
    <>
      {f.loadErr && <Note tone="danger" icon={AlertCircle}>{f.loadErr}</Note>}
      {!f.canEdit && <Note>You can view this setting. Only the super admin changes Finance settings, or a role they allow under "Who can do what in Finance".</Note>}
      {f.v !== undefined && <>
        <select className="tax-select" style={{ maxWidth: 280 }} disabled={!f.canEdit} value={f.v} onChange={e => f.setV(e.target.value)} aria-label="GST rounding">
          {ROUNDING.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
        </select>
        <div className="tax-card-sub" style={{ marginTop: 6 }}>How tax is rounded to the paisa on RCM self-invoices. Sales invoices and supplier bills keep their own line-level GST; this only affects the self-invoice tax computed for reverse-charge bills.</div>
        <SaveBar f={f} />
      </>}
    </>
  );
}

function LockBody() {
  const navigate = useNavigate();
  const [d, setD] = useState(null);
  useEffect(() => { get('/settings/finance').then(setD); }, []);
  return (
    <div className="fset-body-head">
      <div>
        <div className="fset-kv"><span>Books locked up to</span><b>{!d ? '…' : d.__error ? d.__error : d.lock_date ? fmtDate(d.lock_date) : 'No period closed yet'}</b></div>
        <div className="tax-card-sub" style={{ marginTop: 6 }}>Nothing can be posted on or before the lock date. It is set by closing a period — the end of the last closed period — so it cannot disagree with Period Closing.</div>
      </div>
      <button type="button" className="pulse-btn-secondary" onClick={() => navigate('/FinanceAccounting?tab=close')}><ExternalLink size={14} /> Period Closing</button>
    </div>
  );
}

function FyBody() {
  return (
    <>
      <div className="fset-kv"><span>Year runs</span><b>1 April – 31 March</b></div>
      <div className="tax-card-sub" style={{ marginTop: 6 }}>Indian financial year. Reports, depreciation, TDS quarters and the FY selector all use April–March; it is not a choice.</div>
    </>
  );
}

// ── Posting accounts ────────────────────────────────────────────────────────

const LOAN_ROLES = [
  { key: 'receivable_account_code', label: 'Loan / advance receivable', type: 'Asset', required: true, hint: 'What employees owe; principal recovered through payroll reduces it' },
  { key: 'interest_income_account_code', label: 'Interest income on employee loans', type: 'Revenue', required: true, hint: 'The interest part of each instalment' },
  { key: 'disbursement_account_code', label: 'Paid out from (bank / cash)', type: 'Asset', required: false, hint: 'Optional — the account loans are paid from' },
];
const LOAN_ROLE_OF = { receivable_account_code: 'receivable', interest_income_account_code: 'interest_income', disbursement_account_code: 'disbursement' };

export function LoanLedgerAccounts({ onChanged }) {
  const toast = useToast();
  const canApprove = useCanEdit('approve');
  const [m, setM] = useState(null);
  const [chart, setChart] = useState([]);
  const [codes, setCodes] = useState({});
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [mm, cc] = await Promise.all([get('/finance/accounting/loan-gl-mapping'), get('/accounting/chart-of-accounts')]);
    setM(mm);
    setChart(Array.isArray(cc) ? cc.filter(a => a.is_active !== false) : []);
    const acc = mm?.accounts || {};
    setCodes(Object.fromEntries(LOAN_ROLES.map(r => [r.key, acc[LOAN_ROLE_OF[r.key]]?.code || ''])));
  }, []);
  useEffect(() => { load(); }, [load]);
  if (!m) return null;

  const ok = m.status === 'approved';
  const save = async () => {
    setBusy(true); setErr('');
    try { await api.put('/finance/accounting/loan-gl-mapping', { ...codes, disbursement_account_code: codes.disbursement_account_code || null }); toast.success('Loan accounts approved'); setEditing(false); await load(); onChanged?.(); }
    catch (e) { setErr([errText(e, 'Could not save'), ...(e?.response?.data?.problems || [])].join(' — ')); }
    finally { setBusy(false); }
  };
  const withdraw = async () => {
    if (!window.confirm('Withdraw the loan account mapping? Payroll batches that recover a loan will be refused until it is set again.')) return;
    setBusy(true);
    try { await api.delete('/finance/accounting/loan-gl-mapping'); toast.success('Loan account mapping withdrawn'); await load(); onChanged?.(); }
    catch (e) { toast.error(errText(e, 'Could not withdraw')); } finally { setBusy(false); }
  };

  return (
    <Card title={<span className="fset-title-icon"><BookOpen size={16} /> Employee loan accounts</span>}
      sub={ok ? `Payroll splits each loan instalment into these accounts${m.approved_at ? ` · approved ${fmtDate(m.approved_at)}` : ''}`
        : m.__error ? m.__error
        : m.status === 'invalid' ? `Needs attention — ${(m.problems || []).join('; ')}. Loan-recovery payroll is blocked.`
        : 'Not set — a payroll batch that recovers a loan cannot be approved until Finance chooses these accounts.'}
      right={canApprove && !editing && !m.__error && (
        <div style={{ display: 'flex', gap: 8 }}>
          {ok && <button type="button" className="pulse-btn-secondary" onClick={withdraw} disabled={busy}>Withdraw</button>}
          <button type="button" className={ok ? 'pulse-btn-secondary' : 'pulse-btn-primary'} onClick={() => setEditing(true)}>{ok ? 'Change' : 'Choose accounts'}</button>
        </div>
      )}>
      {!editing && ok && (
        <div className="fset-grid">
          {LOAN_ROLES.map(r => { const a = m.accounts?.[LOAN_ROLE_OF[r.key]]; return <div key={r.key} className="fset-kv"><span>{r.label}</span><b>{a ? `${a.code} ${a.name}` : '—'}</b></div>; })}
        </div>
      )}
      {editing && (
        <>
          {err && <Note tone="danger" icon={AlertCircle}>{err}</Note>}
          <div className="tax-settings-grid" style={{ marginTop: err ? 12 : 0 }}>
            {LOAN_ROLES.map(r => (
              <div key={r.key}>
                <label className="tax-lbl" htmlFor={`loan-${r.key}`}>{r.label}{r.required ? ' *' : ''}</label>
                <select id={`loan-${r.key}`} className="tax-select" value={codes[r.key] || ''} onChange={e => setCodes(c => ({ ...c, [r.key]: e.target.value }))}>
                  <option value="">— {r.required ? 'Choose' : 'None'} —</option>
                  {chart.filter(a => a.account_type === r.type).map(a => <option key={a.id} value={a.code}>{a.code} — {a.name}</option>)}
                </select>
                <div className="tax-card-sub" style={{ marginTop: 4 }}>{r.hint}</div>
              </div>
            ))}
          </div>
          <div className="fset-actions">
            <button type="button" className="pulse-btn-secondary" disabled={busy} onClick={() => { setEditing(false); setErr(''); load(); }}>Cancel</button>
            <button type="button" className="pulse-btn-primary" disabled={busy} onClick={save}><Save size={14} /> {busy ? 'Saving…' : 'Approve accounts'}</button>
          </div>
        </>
      )}
      {!canApprove && !ok && <div className="tax-card-sub">Choosing these accounts needs Finance approve access.</div>}
    </Card>
  );
}

function PayrollPostingBody() {
  const navigate = useNavigate();
  return (
    <div className="fset-body-head">
      <div className="tax-card-sub">Not a setting — fixed by the payroll engine. Approving a payroll batch posts the accrual journal in the same transaction (expense, statutory payables, Dr/Cr 2040 Salary Payable); recording the salary payment clears 2040 against 1001 Bank. If an account is missing from the chart, the approval is refused with the reason. PF / ESIC / PT / LWF rates are Payroll's statutory settings.</div>
      <button type="button" className="pulse-btn-secondary" onClick={() => navigate('/PayrollSettings')}><ExternalLink size={14} /> Payroll settings</button>
    </div>
  );
}

// ── Payment approvals ───────────────────────────────────────────────────────

function DprBody({ onSaved }) {
  const toast = useToast();
  const navigate = useNavigate();
  const { role } = useAuth();
  const isSuper = role === 'super_admin';
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { get('/finance/daily-payments/settings').then(setSt); }, []);

  const toggle = async () => {
    const next = !st.required;
    if (!next && !window.confirm('Switch the approval rule OFF? Payments will no longer need an approved Daily Payment Request line.')) return;
    setBusy(true);
    try { const r = await api.put('/finance/daily-payments/settings', { required: next }); setSt(r.data); toast.success(next ? 'Payments now need approval' : 'Approval rule switched off'); onSaved?.(); }
    catch (e) { toast.error(errText(e, 'Could not change the rule')); } finally { setBusy(false); }
  };

  return (
    <>
      <div className="fset-body-head">
        <div className="tax-card-sub">Every payment — supplier bills, batches, expenses, GST, statutory dues — must match a line the super admin approved on the Daily Payment Request.</div>
        <button type="button" className="pulse-btn-secondary" onClick={() => navigate('/PaymentBatch?tab=request')}><ExternalLink size={14} /> Daily Payment Request</button>
      </div>
      {!st ? <div className="fset-empty">Loading…</div> : st.__error ? <Note tone="danger" icon={AlertCircle}>{st.__error}</Note> : (
        <div className="fset-rule">
          <span className={`fset-rule-state${st.required ? ' is-on' : ''}`}>
            {st.required ? <ShieldCheck size={16} /> : <ShieldOff size={16} />}
            {st.required ? 'ON — payments need super admin approval' : 'OFF — payments go out without approval'}
          </span>
          {isSuper
            ? <button type="button" className={st.required ? 'pulse-btn-secondary' : 'pulse-btn-primary'} disabled={busy} onClick={toggle}>{st.required ? 'Switch off' : 'Switch on'}</button>
            : <span className="tax-card-sub">Only the super admin can change this rule.</span>}
        </div>
      )}
      <div className="tax-card-sub" style={{ marginTop: 10 }}>Maker-checker on bills, vouchers and budgets is built in (the person who enters a document cannot approve it) — it has no switch.</div>
    </>
  );
}

// ── Who can do what in Finance (2 Dec 26) ───────────────────────────────────
// One row per role, one switch per action, for the two permissions every
// Finance screen checks (finance, finance_settings). Everyone with Finance
// access sees it; only the super admin changes it. Super admin is always full.
const ACTION_LABEL = { view: 'View', add: 'Add', edit: 'Edit', delete: 'Delete', approve: 'Approve', export: 'Export' };
const FINANCE_ROLES_FIRST = ['finance_manager', 'accounts_exec', 'finance', 'admin', 'department_head', 'manager', 'employee'];
function FinanceAccessBody() {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState('');
  const [showAll, setShowAll] = useState(false);
  const load = useCallback(() => api.get('/finance/access').then(r => setD(r.data)).catch(e => setErr(errText(e, 'Could not load the access list'))), []);
  useEffect(() => { load(); }, [load]);
  if (err && !d) return <Note>{err}</Note>;
  if (!d) return <Note>Loading…</Note>;
  const rank = (c) => { const i = FINANCE_ROLES_FIRST.indexOf(c); return c === 'super_admin' ? -1 : i < 0 ? 99 : i; };
  const roles = [...d.roles].sort((a, b) => rank(a.code) - rank(b.code) || a.label.localeCompare(b.label))
    .filter(r => showAll || rank(r.code) < 99);
  const toggle = async (role, module, action) => {
    const cur = role.perms[module];
    const next = { ...cur, [action]: !cur[action] };
    // Taking View away takes everything away; the server adds View to any other tick.
    if (action === 'view' && cur.view) Object.keys(next).forEach(k => { next[k] = false; });
    setSaving(`${role.code}:${module}`); setErr('');
    try {
      const r = await api.put('/finance/access', { role_code: role.code, module, perms: next });
      setD(p => ({ ...p, roles: p.roles.map(x => (x.code === role.code ? { ...x, perms: { ...x.perms, [module]: r.data.perms } } : x)) }));
    } catch (e) { setErr(errText(e, 'Could not save')); }
    setSaving('');
  };
  const actionsFor = (m) => (m === 'finance_settings' ? ['view', 'edit'] : d.actions);
  return (
    <>
      <Note>{d.can_manage
        ? 'Tick what each role may do. Changes apply at once. Delete never removes anything already in the books: posted entries are cancelled or reversed instead.'
        : 'Only the super admin changes these. This is what each role may do today.'}</Note>
      {err && <Note>{err}</Note>}
      {d.modules.map(m => (
        <div key={m.key} style={{ marginTop: 12 }}>
          <div style={{ fontWeight: 600, fontSize: 13 }}>{m.label}</div>
          <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 6 }}>{m.desc}</div>
          <div style={{ overflowX: 'auto' }}>
            <table className="fset-access">
              <thead><tr><th style={{ textAlign: 'left' }}>Role</th>{actionsFor(m.key).map(a => <th key={a}>{ACTION_LABEL[a]}</th>)}</tr></thead>
              <tbody>
                {roles.map(r => (
                  <tr key={r.code}>
                    <td style={{ textAlign: 'left', whiteSpace: 'nowrap' }}>{r.label}{r.locked ? ' (always all)' : ''}</td>
                    {actionsFor(m.key).map(a => (
                      <td key={a}>
                        <input type="checkbox" aria-label={`${r.label}: ${m.label}: ${ACTION_LABEL[a]}`}
                          checked={!!r.perms[m.key]?.[a]} disabled={!d.can_manage || r.locked || saving === `${r.code}:${m.key}`}
                          onChange={() => toggle(r, m.key, a)} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
      <button type="button" className="pulse-btn-secondary" style={{ marginTop: 10 }} onClick={() => setShowAll(v => !v)}>
        {showAll ? 'Show Finance roles only' : 'Show every role'}
      </button>
    </>
  );
}

// ── The list ────────────────────────────────────────────────────────────────

export const GROUPS = [
  { id: 'accounting', label: 'Accounting' },
  { id: 'tax',        label: 'Tax & Compliance', page: 'ComplianceSettings' },
  { id: 'accounts',   label: 'Posting accounts', note: 'Each mapping is a Finance approval: until it is set, the payments that depend on it are refused rather than posted to a guessed account.' },
  { id: 'approvals',  label: 'Payment approvals' },
  { id: 'elsewhere',  label: 'Related masters', note: 'Records you maintain, not switches — each opens the page where it is used.' },
];

const SETTINGS = [
  { id: 'narration', group: 'accounting', label: 'Require narration on journal lines', keys: 'voucher journal description', Body: NarrationBody },
  { id: 'rounding',  group: 'accounting', label: 'GST rounding (RCM self-invoices)', keys: 'gst tax round paisa', Body: RoundingBody },
  { id: 'lock',      group: 'accounting', label: 'Books locked up to', keys: 'lock date period closing', Body: LockBody },
  { id: 'fy',        group: 'accounting', label: 'Financial year', keys: 'fy april march year', Body: FyBody },
  { id: 'taxids',    group: 'tax', label: 'Company GSTIN / PAN / TAN', keys: 'gstin pan tan registration company profile state', Body: TaxRegistrationsSection },
  { id: 'gstfreq',   group: 'tax', label: 'GST filing frequency & due days', keys: 'gstr-1 gstr-3b qrmp monthly quarterly calendar', Body: GstReturnsSection },
  { id: 'einv',      group: 'tax', label: 'e-Invoicing', keys: 'irn irp einvoice e-invoice', Body: EInvoiceSection },
  { id: 'tdsday',    group: 'tax', label: 'TDS / TCS deposit due day', keys: 'tds tcs challan deposit', Body: TdsSection },
  { id: 'alerts',    group: 'tax', label: 'Tax due-date alerts', keys: 'notification reminder alert', Body: AlertsSection },
  { id: 'paymap',    group: 'accounts', label: 'Bank ledger links (supplier payments)', keys: 'bank ledger payable payment batch f&f', Body: ({ onSaved }) => <BankLedgerLinks onChanged={onSaved} /> },
  { id: 'loanmap',   group: 'accounts', label: 'Employee loan accounts', keys: 'loan advance interest payroll receivable', Body: ({ onSaved }) => <LoanLedgerAccounts onChanged={onSaved} /> },
  { id: 'travelmap', group: 'accounts', label: 'Travel ledger accounts', keys: 'travel claim advance expense', Body: () => <TravelLedgerAccounts /> },
  { id: 'payroll',   group: 'accounts', label: 'Payroll posting', keys: 'salary payable payroll journal 2040', Body: PayrollPostingBody },
  { id: 'dpr',       group: 'approvals', label: 'Payments need super admin approval', keys: 'daily payment request approval maker checker', Body: DprBody },
  { id: 'access',    group: 'approvals', label: 'Who can do what in Finance', keys: 'permission role access view edit delete approve settings who', Body: FinanceAccessBody },
];

const ELSEWHERE = [
  { label: 'Company profile', desc: 'Legal name, GSTIN, PAN, TAN, state — printed on invoices and returns', to: '/CompanyProfile' },
  { label: 'Chart of accounts', desc: 'Ledger accounts and groups', to: '/FinanceAccounting?tab=coa' },
  { label: 'Period closing', desc: 'Close / reopen periods (sets the lock date)', to: '/FinanceAccounting?tab=close' },
  { label: 'Cost centres', desc: 'Department / project dimensions for P&L', to: '/FinanceAccounting?tab=cc' },
  { label: 'Bank accounts', desc: 'Company bank accounts and reconciliation', to: '/BankCash?tab=bank' },
  { label: 'Forex rates', desc: 'Exchange rates, approval of rate changes, revaluation', to: '/FinanceAccounting?tab=forex' },
  { label: 'Payment gateway', desc: 'Online collection; credentials are kept encrypted in Integrations (admin)', to: '/ReceivablesPage?tab=collect' },
  { label: 'Integrations', desc: 'Razorpay and other provider credentials (admin only)', to: '/IntegrationsHub' },
  { label: 'Customer & supplier credit', desc: 'Credit limit, terms and credit hold — on each party', to: '/Parties' },
  { label: 'Budgets', desc: 'Department budgets, revisions and approval', to: '/BudgetManagement' },
  { label: 'Fixed assets', desc: 'Depreciation method and life — set per asset', to: '/FixedAssets' },
  { label: 'Payroll statutory settings', desc: 'PF, ESIC, PT, LWF', to: '/PayrollSettings' },
];

/** Which rows a link opens: ?open=a,b — or the legacy ?tab=<group>. */
function openFromUrl(sp, ids) {
  const open = (sp.get('open') || '').split(',').filter(id => ids.includes(id));
  if (open.length) return open;
  const tab = sp.get('tab');
  return tab ? SETTINGS.filter(x => x.group === tab && ids.includes(x.id)).map(x => x.id) : [];
}

export default function FinanceSettingsList() {
  const navigate = useNavigate();
  const { role, menuAccess } = useAuth();
  const { s, reload } = useSettingsStatus();
  const [sp, setSp] = useSearchParams();
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('all');

  // Tax rows keep the page-access rule they had as the ComplianceSettings tab.
  const groups = useMemo(() => GROUPS.filter(g => !g.page || canRoleOpenPage(role, g.page, { menuAccess })), [role, menuAccess]);
  const settings = useMemo(() => SETTINGS.filter(x => groups.some(g => g.id === x.group)), [groups]);
  const ids = settings.map(x => x.id);
  const [open, setOpen] = useState(() => new Set(openFromUrl(sp, ids)));

  // A link followed while the page is already open (e.g. the Tax Calendar's).
  const urlKey = `${sp.get('open') || ''}|${sp.get('tab') || ''}`;
  useEffect(() => {
    const fromUrl = openFromUrl(sp, ids);
    if (fromUrl.length) setOpen(prev => new Set([...prev, ...fromUrl]));
  }, [urlKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Scroll to the first row a link opened, once its status has loaded.
  const scrolled = useRef(false);
  useEffect(() => {
    if (!s || scrolled.current) return;
    scrolled.current = true;
    const first = settings.find(x => open.has(x.id));
    if (first) document.getElementById(`fset-${first.id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [s]); // eslint-disable-line react-hooks/exhaustive-deps

  const writeUrl = (next) => setSp(next.size ? { open: [...next].join(',') } : {}, { replace: true });
  const toggle = (id) => {
    const next = new Set(open);
    if (next.has(id)) { next.delete(id); reload(); } else next.add(id);
    setOpen(next); writeUrl(next);
  };

  const status = useMemo(() => (s ? statusOf(s) : {}), [s]);
  const needs = settings.filter(x => status[x.id]?.attention).length;
  const term = q.trim().toLowerCase();
  const groupLabel = Object.fromEntries(GROUPS.map(g => [g.id, g.label]));
  const shown = settings.filter(x =>
    (filter === 'all' || (filter === 'attention' ? !!status[x.id]?.attention : !status[x.id]?.attention))
    && (!term || `${x.label} ${x.keys} ${groupLabel[x.group]}`.toLowerCase().includes(term)));
  const masters = filter === 'all' ? ELSEWHERE.filter(e => !term || `${e.label} ${e.desc} related masters`.toLowerCase().includes(term)) : [];
  const allOpen = shown.length > 0 && shown.every(x => open.has(x.id));
  const setAll = (on) => {
    const next = new Set(open);
    shown.forEach(x => (on ? next.add(x.id) : next.delete(x.id)));
    if (!on) reload();
    setOpen(next); writeUrl(next);
  };

  return (
    <div className="tax-root fset-root">
      {s && (needs
        ? <Note tone="danger" icon={AlertCircle}>{needs} setting{needs > 1 ? 's need' : ' needs'} attention — each one blocks or weakens a posting. Click it to open and fix.</Note>
        : <Note tone="success" icon={CheckCircle2}>Every Finance setting that gates posting is set.</Note>)}

      <div className="fset-toolbar">
        <label className="fset-search">
          <Search size={14} />
          <input className="tax-input" placeholder="Find a setting — e.g. TAN, loan, rounding" value={q} onChange={e => setQ(e.target.value)} aria-label="Find a setting" />
        </label>
        <div className="fset-chips" role="group" aria-label="Filter">
          {[['all', `All (${settings.length})`], ['attention', `Needs attention (${needs})`], ['ok', `Set (${settings.length - needs})`]].map(([k, l]) => (
            <button key={k} type="button" className={`fset-chip${filter === k ? ' is-on' : ''}`} onClick={() => setFilter(k)}>{l}</button>
          ))}
        </div>
        <button type="button" className="pulse-btn-secondary fset-expand" disabled={!shown.length} onClick={() => setAll(!allOpen)}>
          {allOpen ? <><ChevronsUp size={14} /> Collapse all</> : <><ChevronsDown size={14} /> Expand all</>}
        </button>
      </div>

      {!s ? <div className="fset-empty">Loading…</div> : (!shown.length && !masters.length) ? <div className="fset-empty">No setting matches.</div> : (
        groups.map(g => {
          if (g.id === 'elsewhere') {
            if (!masters.length) return null;
            return (
              <section key={g.id} className="fset-group" id={`fset-g-${g.id}`}>
                <h3 className="fset-group-title">{g.label}</h3>
                {g.note && <div className="fset-group-note">{g.note}</div>}
                <div className="fset-acc">
                  {masters.map(e => (
                    <button key={e.to + e.label} type="button" className="fset-acc-head" onClick={() => navigate(e.to)}>
                      <span className="fset-acc-label">{e.label}<span className="fset-row-tab">{e.desc}</span></span>
                      <ExternalLink size={15} className="fset-acc-go" aria-hidden />
                    </button>
                  ))}
                </div>
              </section>
            );
          }
          const rows = shown.filter(x => x.group === g.id);
          if (!rows.length) return null;
          return (
            <section key={g.id} className="fset-group" id={`fset-g-${g.id}`}>
              <h3 className="fset-group-title">{g.label}</h3>
              {g.note && <div className="fset-group-note">{g.note}</div>}
              <div className="fset-acc">
                {rows.map(x => {
                  const isOpen = open.has(x.id);
                  const st = status[x.id] || {};
                  const Body = x.Body;
                  return (
                    <div key={x.id} id={`fset-${x.id}`} className={`fset-acc-item${isOpen ? ' is-open' : ''}${st.attention ? ' is-attn' : ''}`}>
                      <button type="button" className="fset-acc-head" aria-expanded={isOpen} aria-controls={`fset-body-${x.id}`} onClick={() => toggle(x.id)}>
                        <ChevronRight size={16} className="fset-acc-chev" aria-hidden />
                        <span className="fset-acc-label">{x.label}</span>
                        {st.text && <Badge tone={st.tone}>{st.text}</Badge>}
                      </button>
                      {isOpen && (
                        <div className="fset-acc-body" id={`fset-body-${x.id}`}>
                          <Body onSaved={reload} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          );
        })
      )}
    </div>
  );
}
