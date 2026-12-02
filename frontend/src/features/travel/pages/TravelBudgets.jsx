import { useState, useEffect, useCallback } from 'react';
import { Wallet, Plus, AlertTriangle, CheckCircle, Ban } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell, rowOpen } from '@/components/pulse-ui';
import { useToast } from '@/context/ToastContext';
import { fmtDate } from '@/utils/dateFormatter';
import { fmt } from './travelUtils';
import { Dialog, Field, ErrorBox, LookupSelect, inputStyle, grid2, th, td, btn, apiError } from '../components/travelUi';

/**
 * Travel Budgets (27 Nov 26) — Finance sets a travel budget for a project,
 * customer, supplier, department or the whole company, for a period.
 *
 *   Used = actual (paid claims + confirmed bookings) + committed (approved
 *          trips' budget not yet spent), over trips starting in the period.
 *   At "alert at" % and again at 100 % the travel / finance desks get a
 *   notification. "Block approvals over budget" makes the trip approval refuse
 *   a trip that would take the budget past 100 %; otherwise the approver sees
 *   a warning in Travel Approvals.
 *
 * Finance / admin edit; the travel desks and line managers read.
 */
const SCOPES = [
  { key: 'project', label: 'Project' },
  { key: 'customer', label: 'Customer' },
  { key: 'vendor', label: 'Supplier' },
  { key: 'department', label: 'Department' },
  { key: 'company', label: 'Whole company' },
];
const SCOPE_LABEL = Object.fromEntries(SCOPES.map(s => [s.key, s.label]));

// Indian financial year containing today.
function currentFy() {
  const d = new Date();
  const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  return { period_from: `${y}-04-01`, period_to: `${y + 1}-03-31` };
}
const EMPTY = () => ({ scope_type: 'project', project_id: '', customer_id: '', vendor_id: '', department: '',
  ...currentFy(), amount: '', alert_pct: 80, block_over: false, notes: '' });

function Meter({ pct, state }) {
  const color = state === 'over' ? '#ef4444' : state === 'warning' ? '#f59e0b' : '#10b981';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 140 }}>
      <div style={{ flex: 1, height: 8, background: '#f3f4f6', borderRadius: 4, overflow: 'hidden' }}>
        <div style={{ width: `${Math.min(100, pct)}%`, height: '100%', background: color }} />
      </div>
      <span style={{ fontSize: 12, fontWeight: 700, color, minWidth: 44, textAlign: 'right' }}>{pct}%</span>
    </div>
  );
}

const STATE = {
  ok:      { label: 'Within budget', color: '#166534', bg: '#dcfce7', Icon: CheckCircle },
  warning: { label: 'Near the limit', color: '#92400e', bg: '#fef3c7', Icon: AlertTriangle },
  over:    { label: 'Over budget', color: '#991b1b', bg: '#fee2e2', Icon: Ban },
};

export default function TravelBudgets() {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [canEdit, setCanEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [form, setForm] = useState(null);
  const [formErr, setFormErr] = useState('');
  const [saving, setSaving] = useState(false);
  const [departments, setDepartments] = useState([]);

  const load = useCallback(() => {
    setLoading(true); setErr('');
    api.get('/travel/budgets')
      .then(r => { setRows(r.data?.budgets || []); setCanEdit(!!r.data?.can_edit); })
      .catch(e => { setRows([]); setErr(apiError(e, 'Could not load the travel budgets')); })
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    api.get('/travel/analytics/filter-options').then(r => setDepartments(r.data?.departments || [])).catch(() => {});
  }, []);

  const fld = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const open = (b) => {
    setFormErr('');
    setForm(b ? {
      id: b.id, scope_type: b.scope_type, project_id: b.project_id || '', customer_id: b.customer_id || '', vendor_id: b.vendor_id || '',
      department: b.department || '', period_from: String(b.period_from).slice(0, 10), period_to: String(b.period_to).slice(0, 10),
      amount: b.amount, alert_pct: b.alert_pct, block_over: !!b.block_over, notes: b.notes || '',
    } : EMPTY());
  };
  const save = async () => {
    const f = form;
    if (!(Number(f.amount) > 0)) { setFormErr('Give the budget amount.'); return; }
    if (!f.period_from || !f.period_to) { setFormErr('Give the period.'); return; }
    setSaving(true); setFormErr('');
    try {
      const body = { ...f, amount: Number(f.amount), alert_pct: Number(f.alert_pct) };
      if (f.id) await api.put(`/travel/budgets/${f.id}`, body); else await api.post('/travel/budgets', body);
      toast.success(f.id ? 'Budget updated' : 'Budget added');
      setForm(null); load();
    } catch (e) { setFormErr(apiError(e, 'Could not save the budget')); }
    finally { setSaving(false); }
  };
  const remove = async () => {
    if (!window.confirm('Remove this travel budget? Spend already recorded is not affected.')) return;
    try { await api.delete(`/travel/budgets/${form.id}`); toast.success('Budget removed'); setForm(null); load(); }
    catch (e) { setFormErr(apiError(e, 'Could not remove the budget')); }
  };

  const totals = rows.reduce((t, b) => ({ amount: t.amount + b.amount, used: t.used + b.used, over: t.over + (b.state === 'over' ? 1 : 0), warn: t.warn + (b.state === 'warning' ? 1 : 0) }),
    { amount: 0, used: 0, over: 0, warn: 0 });

  return (
    <PageShell dock={
      <PageHero icon={Wallet} eyebrow="Travel" title="Travel Budgets"
        subtitle="Budget vs spend per project, customer, supplier or department — with alerts before it runs out"
        actions={canEdit ? <button style={btn('primary')} onClick={() => open(null)}><Plus size={14} /> Add budget</button> : null} />
    }>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 14, marginBottom: 18 }}>
        {[['Budgets', rows.length], ['Total budget', fmt(totals.amount)], ['Used (spent + committed)', fmt(totals.used)],
          ['Near the limit', totals.warn], ['Over budget', totals.over]].map(([l, v]) => (
          <div key={l} style={{ background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, padding: 16 }}>
            <div style={{ fontSize: 11, color: '#9ca3af', textTransform: 'uppercase', letterSpacing: '0.5px', fontWeight: 500 }}>{l}</div>
            <div style={{ fontSize: 22, fontWeight: 700, color: '#1f2937', marginTop: 6 }}>{v}</div>
          </div>
        ))}
      </div>

      <div style={{ background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, overflow: 'hidden' }}>
        <ErrorBox>{err}</ErrorBox>
        {loading ? <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Loading…</div>
          : rows.length === 0 ? (
            <div style={{ padding: 48, textAlign: 'center', color: '#9ca3af' }}>
              <Wallet size={34} color="#d1d5db" />
              <p>No travel budgets yet.{canEdit ? ' Add one for a project, customer, supplier or department.' : ' Finance sets them.'}</p>
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead><tr style={{ background: '#f9fafb' }}>
                  {['For', 'Period', 'Budget', 'Spent', 'Committed', 'Remaining', 'Used', 'Status', 'Rule'].map(h => <th key={h} style={th}>{h}</th>)}
                </tr></thead>
                <tbody>{rows.map(b => {
                  const st = STATE[b.state] || STATE.ok;
                  return (
                    <tr key={b.id} {...rowOpen(() => (canEdit ? open(b) : null), { borderBottom: '1px solid #f3f4f6', cursor: canEdit ? 'pointer' : 'default' })}>
                      <td style={td}><div style={{ fontWeight: 600 }}>{b.label}</div><div style={{ fontSize: 11, color: '#9ca3af' }}>{SCOPE_LABEL[b.scope_type]}{b.notes ? ` · ${b.notes}` : ''}</div></td>
                      <td style={{ ...td, whiteSpace: 'nowrap' }}>{fmtDate(b.period_from)} → {fmtDate(b.period_to)}</td>
                      <td style={{ ...td, fontWeight: 600 }}>{fmt(b.amount)}</td>
                      <td style={td}>{fmt(b.actual)}</td>
                      <td style={td}>{fmt(b.committed)}</td>
                      <td style={{ ...td, color: b.remaining < 0 ? '#dc2626' : '#374151', fontWeight: 600 }}>{fmt(b.remaining)}</td>
                      <td style={td}><Meter pct={b.used_pct} state={b.state} /></td>
                      <td style={td}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '3px 8px', borderRadius: 10, fontSize: 11, fontWeight: 600, background: st.bg, color: st.color }}><st.Icon size={11} /> {st.label}</span></td>
                      <td style={{ ...td, fontSize: 12, color: '#6b7280' }}>Alert at {b.alert_pct}%{b.block_over ? ' · blocks approvals over budget' : ''}</td>
                    </tr>
                  );
                })}</tbody>
              </table>
            </div>
          )}
      </div>
      <p style={{ fontSize: 12, color: '#6b7280', marginTop: 10 }}>
        Spent = paid expense claims + confirmed travel-desk bookings. Committed = approved trips' budget not spent yet. Only trips starting inside the period count.
      </p>

      {form && (
        <Dialog title={form.id ? 'Edit travel budget' : 'Add travel budget'} width={620} onClose={() => setForm(null)} footer={<>
          {form.id && <button style={btn('danger')} onClick={remove} disabled={saving}>Remove</button>}
          <button style={btn()} onClick={() => setForm(null)} disabled={saving}>Cancel</button>
          <button style={btn('primary')} onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        </>}>
          <ErrorBox>{formErr}</ErrorBox>
          <div style={grid2}>
            <Field label="Budget for" required>
              <select value={form.scope_type} onChange={e => fld('scope_type', e.target.value)} style={inputStyle} aria-label="Budget for">
                {SCOPES.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
            </Field>
            {form.scope_type === 'project' && <Field label="Project" required><LookupSelect kind="projects" value={form.project_id} onChange={v => fld('project_id', v)} ariaLabel="Project" /></Field>}
            {form.scope_type === 'customer' && <Field label="Customer" required><LookupSelect kind="customers" value={form.customer_id} onChange={v => fld('customer_id', v)} ariaLabel="Customer" /></Field>}
            {form.scope_type === 'vendor' && <Field label="Supplier" required><LookupSelect kind="vendors" value={form.vendor_id} onChange={v => fld('vendor_id', v)} ariaLabel="Supplier" /></Field>}
            {form.scope_type === 'department' && <Field label="Department" required>
              <select value={form.department} onChange={e => fld('department', e.target.value)} style={inputStyle} aria-label="Department">
                <option value="">Choose…</option>
                {departments.map(d => <option key={d} value={d}>{d}</option>)}
              </select>
            </Field>}
            <Field label="From" required><input type="date" value={form.period_from} onChange={e => fld('period_from', e.target.value)} style={inputStyle} aria-label="From" /></Field>
            <Field label="To" required><input type="date" value={form.period_to} onChange={e => fld('period_to', e.target.value)} style={inputStyle} aria-label="To" /></Field>
            <Field label="Budget (₹)" required><input type="number" min="1" value={form.amount} onChange={e => fld('amount', e.target.value)} style={inputStyle} aria-label="Budget amount" /></Field>
            <Field label="Alert at (%)" hint="Travel and finance desks are notified at this share, and again at 100%">
              <input type="number" min="1" max="100" value={form.alert_pct} onChange={e => fld('alert_pct', e.target.value)} style={inputStyle} aria-label="Alert at percent" />
            </Field>
            <Field label="Notes" full><input value={form.notes} onChange={e => fld('notes', e.target.value)} style={inputStyle} aria-label="Notes" /></Field>
          </div>
          <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13 }}>
            <input type="checkbox" checked={form.block_over} onChange={e => fld('block_over', e.target.checked)} style={{ accentColor: '#6B3FDB', marginTop: 2 }} />
            <span><b>Block approvals over budget</b> — a manager cannot approve a trip that takes this budget past 100% until Finance raises it. Off: the manager only sees a warning.</span>
          </label>
        </Dialog>
      )}
    </PageShell>
  );
}
