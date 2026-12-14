/**
 * SalesSettings — only settings that take effect (3 Dec 26).
 *
 * The page offered 9 settings; an audit found the server stored them and nothing
 * else ever read sales_settings. Now each one shown is used:
 *   quotation_validity_days — "Valid until" on a new quotation
 *   default_tax_rate        — the tax % on a new quotation
 *   quotation_prefix / order_prefix — the number prefix (QT-0001 / SO-0001);
 *                             the running number stays one sequence (7 Dec 26)
 *   require_approval_above  — a quotation above this total needs a manager's
 *                             approval before it is sent or becomes an order
 *   auto_invoice_on_delivery — Mark Delivered also raises the invoice
 * Not offered (no behaviour behind them): currency (₹ throughout), default place
 * of supply (each order picks intra / inter state), financial year (company FY).
 */
import { useEffect, useState } from 'react';
import { Settings } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { usePageAccess } from '@/hooks/usePageAccess';
import ReadOnlyBanner from '@/components/ReadOnlyBanner';
import { PageHero, PageShell } from '@/components/pulse-ui';

const card = { background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, padding: 20 };
const input = { padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, width: 120, background: '#fff' };

// ── Commission rules (9 Dec 26, owner) ───────────────────────────────────────
// Commission is paid on the yearly target achieved. Stored as the payroll rule
// 'incentive.sales' (the one Payroll pays from) through PUT /sales/commission/rules;
// only a sales manager or an admin may change it (owner: sales changes the rules).
// Two methods:
//   Variable pay (the owner's sheet, default): variable pay = a % of the person's
//     fixed salary, the % chosen by their total-CTC band; paid as variable pay ×
//     achievement %, from 60% up, no cap unless one is set. Suggested target =
//     40 × total CTC ÷ 60%.
//   Bands: the achievement % picks one band that pays a % of salary / sales / ₹.
const PAYS = { pct_salary: "% of the year's salary", pct_sales: '% of sales achieved', fixed: 'Fixed amount (₹)' };
const TEMPLATE = [
  { from_pct: '0',   to_pct: '60',  type: 'pct_salary', amount: '0' },
  { from_pct: '60',  to_pct: '80',  type: 'pct_salary', amount: '' },
  { from_pct: '80',  to_pct: '100', type: 'pct_salary', amount: '' },
  { from_pct: '100', to_pct: '120', type: 'pct_salary', amount: '' },
  { from_pct: '120', to_pct: '',    type: 'pct_salary', amount: '' },
];
// The owner's "Guideline for Variable CTC" (amounts in lakh, by TOTAL CTC).
const CTC_TEMPLATE = [
  { from: '0',  to: '3',  pct: '0' },
  { from: '3',  to: '6',  pct: '5' },
  { from: '6',  to: '9',  pct: '7.5' },
  { from: '9',  to: '12', pct: '10' },
  { from: '12', to: '',   pct: '15' },
];
const BASIS = { ctc: 'Fixed CTC (gross + employer PF/ESI) × 12', gross: 'Monthly gross × 12', basic: 'Basic × 12' };
const LAKH = 100000;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const txt = v => (v == null ? '' : String(v));
const lakh = v => (v == null ? '' : String(Math.round((Number(v) / LAKH) * 1000) / 1000));
const inr = n => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
const cell = { padding: '6px 8px', border: '1px solid #e5e7eb', borderRadius: 6, fontSize: 13, width: '100%', boxSizing: 'border-box', background: '#fff' };
const th = { padding: 6 };
const smallBtn = { padding: '6px 12px', border: '1px solid #e5e7eb', borderRadius: 8, background: '#fff', color: '#374151', fontSize: 12, fontWeight: 600, cursor: 'pointer' };
const addBtn = { marginTop: 10, padding: '7px 14px', border: '1px dashed #c4b5fd', borderRadius: 8, background: '#f5f3ff', color: '#6B3FDB', fontSize: 13, fontWeight: 600, cursor: 'pointer' };

function checkBands(bands) {
  const p = [];
  const sorted = [...bands].sort((a, b) => Number(a.from_pct) - Number(b.from_pct));
  sorted.forEach((b, i) => {
    const n = `Band ${i + 1}`;
    if (b.from_pct === '' || !(Number(b.from_pct) >= 0)) p.push(`${n}: enter the From %`);
    if (b.to_pct !== '' && !(Number(b.to_pct) > Number(b.from_pct))) p.push(`${n}: To % must be above From %`);
    if (b.amount === '' || !(Number(b.amount) >= 0)) p.push(`${n}: enter what it pays (0 for nothing)`);
    else if (b.type !== 'fixed' && Number(b.amount) > 100) p.push(`${n}: a percentage cannot be above 100`);
    const nx = sorted[i + 1];
    if (nx && (b.to_pct === '' || Number(b.to_pct) > Number(nx.from_pct))) p.push(`${n} overlaps band ${i + 2}`);
    if (nx && b.to_pct !== '' && Number(b.to_pct) < Number(nx.from_pct)) p.push(`Gap between ${b.to_pct}% and ${nx.from_pct}% — nobody in it would be paid`);
  });
  if (sorted.length && sorted[sorted.length - 1].to_pct !== '') p.push('The last band should have no upper limit (leave To % blank) so above-target sales are paid too');
  return p;
}

function checkCtcBands(bands) {
  const p = [];
  if (!bands.length) p.push('Add at least one CTC band');
  const sorted = [...bands].sort((a, b) => Number(a.from) - Number(b.from));
  sorted.forEach((b, i) => {
    const n = `CTC band ${i + 1}`;
    if (b.from === '' || !(Number(b.from) >= 0)) p.push(`${n}: enter the From (lakh)`);
    if (b.to !== '' && !(Number(b.to) > Number(b.from))) p.push(`${n}: To must be above From`);
    if (b.pct === '' || !(Number(b.pct) >= 0) || Number(b.pct) > 100) p.push(`${n}: variable % must be 0 to 100`);
    const nx = sorted[i + 1];
    if (nx && (b.to === '' || Number(b.to) > Number(nx.from))) p.push(`${n} overlaps CTC band ${i + 2}`);
    if (nx && b.to !== '' && Number(b.to) < Number(nx.from)) p.push(`Gap between ₹${b.to} L and ₹${nx.from} L`);
  });
  if (sorted.length && sorted[sorted.length - 1].to !== '') p.push('The last CTC band should have no upper limit (leave To blank)');
  return p;
}

/** Same rule as the server (salesIncentive.service.js variableBandFor/variablePayAmount). */
function workOut({ fixed, pct, bands, minPct, capPct, times }) {
  const sorted = bands.map(b => ({ from: Number(b.from) * LAKH, to: b.to === '' ? null : Number(b.to) * LAKH, pct: Number(b.pct) || 0 }))
    .sort((a, b) => a.from - b.from);
  const inBand = (b, v) => v >= b.from && (b.to == null || v < b.to);
  const band = sorted.find(b => inBand(b, fixed * (1 + b.pct / 100))) || sorted.find(b => inBand(b, fixed));
  const vPct = band?.pct || 0;
  const variable = Math.round((fixed * vPct) / 100);
  const total = fixed + variable;
  const target = times > 0 && minPct > 0 ? Math.round((times * total) / (minPct / 100)) : null;
  const pays = p => (vPct > 0 && p >= minPct ? Math.round((fixed * vPct * (capPct != null ? Math.min(p, capPct) : p)) / 10000) : 0);
  return { vPct, variable, total, target, amount: pays(pct), pays };
}

function CommissionRules({ toast }) {
  const [rule, setRule] = useState(null);
  const [canEdit, setCanEdit] = useState(false);
  const [method, setMethod] = useState('variable_pay');
  const [bands, setBands] = useState([]);
  const [ctcBands, setCtcBands] = useState(CTC_TEMPLATE.map(b => ({ ...b })));
  const [minPct, setMinPct] = useState('60');
  const [capPct, setCapPct] = useState('');
  const [times, setTimes] = useState('40');
  const [basis, setBasis] = useState('ctc');
  const [payMonth, setPayMonth] = useState('4');
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);
  const [exFixed, setExFixed] = useState('10.99');
  const [exPct, setExPct] = useState('100');

  const load = async () => {
    try {
      const { data } = await api.get('/sales/commission/rules');
      const r = data?.rule || { salary_basis: 'basic', pay_month: 4, slabs: [] };
      setRule(r); setCanEdit(!!data?.can_edit);
      const isSaved = r.method === 'variable_pay' || (r.slabs || []).length > 0;
      setMethod(isSaved ? (r.method === 'variable_pay' ? 'variable_pay' : 'slabs') : 'variable_pay');
      setBasis(isSaved ? (r.salary_basis || 'basic') : 'ctc'); setPayMonth(String(r.pay_month || 4));
      setBands((r.slabs || []).length
        ? [...r.slabs].sort((a, b) => Number(a.from_pct) - Number(b.from_pct)).map(sl => ({ from_pct: txt(sl.from_pct), to_pct: txt(sl.to_pct), type: sl.type, amount: txt(sl.amount) }))
        : TEMPLATE.map(b => ({ ...b })));
      if (r.method === 'variable_pay') {
        setCtcBands([...(r.variable_bands || [])].sort((a, b) => Number(a.from_ctc) - Number(b.from_ctc))
          .map(b => ({ from: lakh(b.from_ctc), to: b.to_ctc == null ? '' : lakh(b.to_ctc), pct: txt(b.pct) })));
        setMinPct(txt(r.min_pct ?? 60)); setCapPct(txt(r.cap_pct)); setTimes(txt(r.target_times_ctc));
      }
    } catch { setRule({ slabs: [] }); setBands(TEMPLATE.map(b => ({ ...b }))); toast.error('Could not load the commission rules'); }
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const setBand = (i, patch) => setBands(bs => bs.map((b, n) => (n === i ? { ...b, ...patch } : b)));
  const setCtc = (i, patch) => setCtcBands(bs => bs.map((b, n) => (n === i ? { ...b, ...patch } : b)));
  const slabProblems = checkBands(bands);
  const problems = method === 'variable_pay'
    ? [...checkCtcBands(ctcBands),
      ...(!(Number(minPct) >= 0) || minPct === '' ? ['Enter the % below which nothing is paid (e.g. 60)'] : []),
      ...(capPct !== '' && !(Number(capPct) >= Number(minPct)) ? ['The cap must be blank or not below the starting %'] : []),
      ...(times !== '' && !(Number(times) > 0) ? ['Target “times CTC” must be above 0, or blank'] : [])]
    : slabProblems;

  const save = async () => {
    if (problems.length) { toast.error(problems[0]); return; }
    setSaving(true); setMsg(null);
    try {
      const slabs = slabProblems.length ? [] : bands.map(b => ({ from_pct: Number(b.from_pct), to_pct: b.to_pct === '' ? null : Number(b.to_pct), type: b.type, amount: Number(b.amount) }));
      const value = method === 'variable_pay'
        ? { method, salary_basis: basis, pay_month: parseInt(payMonth, 10), slabs,
            min_pct: Number(minPct), cap_pct: capPct === '' ? null : Number(capPct), target_times_ctc: times === '' ? null : Number(times),
            variable_bands: ctcBands.map(b => ({ from_ctc: Math.round(Number(b.from) * LAKH), to_ctc: b.to === '' ? null : Math.round(Number(b.to) * LAKH), pct: Number(b.pct) })) }
        : { method, salary_basis: basis, pay_month: parseInt(payMonth, 10), slabs };
      await api.put('/sales/commission/rules', { value });
      setMsg('Saved. The new rules apply to the current year.');
      toast.success('Commission rules saved');
      load();
    } catch (e) {
      toast.error(e?.response?.data?.error || e?.response?.data?.message || 'Could not save');
    } finally { setSaving(false); }
  };

  const disabled = !canEdit || saving;
  const ex = workOut({ fixed: (Number(exFixed) || 0) * LAKH, pct: Number(exPct) || 0, bands: checkCtcBands(ctcBands).length ? [] : ctcBands,
    minPct: Number(minPct) || 0, capPct: capPct === '' ? null : Number(capPct), times: Number(times) || 0 });
  const saved = rule && (rule.method === 'variable_pay' || (rule.slabs || []).length > 0);
  const radio = (v, label) => (
    <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', marginRight: 18, cursor: disabled ? 'default' : 'pointer' }}>
      <input type="radio" name="commission-method" checked={method === v} disabled={disabled} onChange={() => setMethod(v)} /> {label}
    </label>
  );

  return (
    <div style={{ ...card, marginTop: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div style={{ maxWidth: 680 }}>
          <div style={{ fontSize: 15, fontWeight: 700 }}>Commission rules</div>
          <div style={{ fontSize: 12, color: '#6b7280', marginTop: 4, lineHeight: 1.6 }}>
            Commission is paid on the <strong>yearly target achieved</strong> (Sales → Targets), once a year — Payroll adds it to salary after 31 March.
            Only a sales manager or an admin can change these rules.
          </div>
        </div>
        {canEdit && <button type="button" onClick={save} disabled={saving || !rule}
          style={{ padding: '8px 16px', border: 'none', borderRadius: 8, background: '#6B3FDB', color: '#fff', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: saving ? 0.7 : 1 }}>{saving ? 'Saving…' : 'Save commission rules'}</button>}
      </div>
      {rule && !canEdit && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 8 }}>You can see these rules; a sales manager or an admin changes them.</div>}

      <div style={{ margin: '14px 0 6px', fontSize: 13 }}>
        {radio('variable_pay', 'Variable pay: % of salary × achievement')}
        {radio('slabs', 'Bands: a fixed payout per achievement band')}
      </div>

      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', margin: '10px 0 14px', fontSize: 13 }}>
        <label>Salary used{' '}
          <select value={basis} disabled={disabled} onChange={e => setBasis(e.target.value)} style={{ ...cell, width: 'auto' }}>
            {Object.entries(BASIS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
        <label>Paid in the payroll of{' '}
          <select value={payMonth} disabled={disabled} onChange={e => setPayMonth(e.target.value)} style={{ ...cell, width: 'auto' }}>
            {MONTHS.map((m, i) => <option key={m} value={String(i + 1)}>{m}</option>)}
          </select>
        </label>
      </div>

      {method === 'variable_pay' ? (
        <>
          <div style={{ fontSize: 12, color: '#6b7280', lineHeight: 1.6, marginBottom: 10 }}>
            Each salesperson&apos;s <strong>variable pay</strong> = a % of their fixed salary for the year; the % depends on their total CTC (fixed + variable).
            They get <strong>variable pay × achievement %</strong> — 60% achieved pays 60% of it, 150% pays 150% — once they reach the starting %.
          </div>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 12, fontSize: 13, alignItems: 'center' }}>
            <label>No commission below{' '}
              <input aria-label="No commission below" type="number" min="0" value={minPct} disabled={disabled} onChange={e => setMinPct(e.target.value)} style={{ ...cell, width: 80 }} /> % achieved
            </label>
            <label>Highest % paid{' '}
              <input aria-label="Highest % paid" type="number" min="0" value={capPct} placeholder="no cap" disabled={disabled} onChange={e => setCapPct(e.target.value)} style={{ ...cell, width: 90 }} /> %
            </label>
            <label>Suggested target = {' '}
              <input aria-label="Target times CTC" type="number" min="0" value={times} placeholder="none" disabled={disabled} onChange={e => setTimes(e.target.value)} style={{ ...cell, width: 70 }} />
              {' '}× total CTC ÷ {minPct || '…'}%
            </label>
          </div>

          <div style={{ fontSize: 12, fontWeight: 700, color: '#374151', margin: '6px 0' }}>Variable pay by total CTC (₹ lakh a year)</div>
          <table style={{ width: '100%', maxWidth: 640, borderCollapse: 'collapse', fontSize: 13 }}>
            <thead><tr style={{ textAlign: 'left', color: '#6b7280', fontSize: 11, textTransform: 'uppercase' }}>
              <th style={th}>Total CTC from (L)</th><th style={th}>To (L, blank = no limit)</th><th style={th}>Variable % of fixed</th><th />
            </tr></thead>
            <tbody>
              {ctcBands.map((b, i) => (
                <tr key={i} style={{ borderTop: '1px solid #f3f4f6' }}>
                  <td style={{ padding: 6 }}><input aria-label={`CTC band ${i + 1} from`} type="number" min="0" step="0.1" value={b.from} disabled={disabled} onChange={e => setCtc(i, { from: e.target.value })} style={cell} /></td>
                  <td style={{ padding: 6 }}><input aria-label={`CTC band ${i + 1} to`} type="number" min="0" step="0.1" value={b.to} placeholder="no limit" disabled={disabled} onChange={e => setCtc(i, { to: e.target.value })} style={cell} /></td>
                  <td style={{ padding: 6 }}><input aria-label={`CTC band ${i + 1} variable`} type="number" min="0" max="100" step="0.5" value={b.pct} disabled={disabled} onChange={e => setCtc(i, { pct: e.target.value })} style={cell} /></td>
                  <td style={{ padding: 6, width: 80 }}>{!disabled && <button type="button" style={smallBtn} onClick={() => setCtcBands(bs => bs.filter((_, n) => n !== i))}>Remove</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!disabled && <button type="button" style={addBtn} onClick={() => setCtcBands(bs => [...bs, { from: bs[bs.length - 1]?.to || '', to: '', pct: '' }])}>+ Add CTC band</button>}

          <div style={{ marginTop: 16, padding: 14, background: '#f9fafb', borderRadius: 10, fontSize: 13 }}>
            <div style={{ fontWeight: 700, marginBottom: 8 }}>Try it</div>
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
              <label>Fixed salary <input aria-label="Example fixed salary" type="number" min="0" step="0.1" value={exFixed} onChange={e => setExFixed(e.target.value)} style={{ ...cell, width: 90 }} /> lakh a year</label>
              <label>Achieved <input aria-label="Example achievement" type="number" min="0" value={exPct} onChange={e => setExPct(e.target.value)} style={{ ...cell, width: 80 }} /> %</label>
            </div>
            <div style={{ lineHeight: 1.8 }}>
              Variable pay {ex.vPct}% = <strong>{inr(ex.variable)}</strong> · Total CTC {inr(ex.total)}
              {ex.target != null && <> · Suggested target <strong>₹{(ex.target / 1e7).toFixed(2)} Cr</strong></>}
              <br />Commission at {Number(exPct) || 0}%: <strong>{inr(ex.amount)}</strong>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
              {[Number(minPct) - 1, Number(minPct), 80, 100, 150, 200].filter((v, i, a) => v >= 0 && a.indexOf(v) === i).sort((a, b) => a - b).map(p => (
                <span key={p} style={{ padding: '4px 8px', background: '#fff', border: '1px solid #e5e7eb', borderRadius: 6, fontSize: 12 }}>{p}% → {inr(ex.pays(p))}</span>
              ))}
            </div>
          </div>
        </>
      ) : (
        <>
          <div style={{ fontSize: 12, color: '#6b7280', lineHeight: 1.6, marginBottom: 10 }}>
            The share of the target achieved picks one band; the band pays a % of the year&apos;s salary (or of sales, or a fixed amount). A band that pays 0 means no commission.
            From % is included, To % is not; leave the last To % blank so achievement above 100% is paid too.
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: 'left', color: '#6b7280', fontSize: 11, textTransform: 'uppercase' }}>
                <th style={th}>Achieved from %</th><th style={th}>To % (blank = no limit)</th>
                <th style={th}>Pays</th><th style={th}>% or ₹</th><th style={th}>Means</th><th />
              </tr>
            </thead>
            <tbody>
              {bands.map((b, i) => (
                <tr key={i} style={{ borderTop: '1px solid #f3f4f6' }}>
                  <td style={{ padding: 6, width: 110 }}><input aria-label={`Band ${i + 1} from`} type="number" min="0" value={b.from_pct} disabled={disabled} onChange={e => setBand(i, { from_pct: e.target.value })} style={cell} /></td>
                  <td style={{ padding: 6, width: 130 }}><input aria-label={`Band ${i + 1} to`} type="number" min="0" value={b.to_pct} placeholder="no limit" disabled={disabled} onChange={e => setBand(i, { to_pct: e.target.value })} style={cell} /></td>
                  <td style={{ padding: 6, width: 200 }}>
                    <select aria-label={`Band ${i + 1} pays`} value={b.type} disabled={disabled} onChange={e => setBand(i, { type: e.target.value })} style={cell}>
                      {Object.entries(PAYS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                  </td>
                  <td style={{ padding: 6, width: 110 }}><input aria-label={`Band ${i + 1} amount`} type="number" min="0" step="0.1" value={b.amount} placeholder="enter" disabled={disabled} onChange={e => setBand(i, { amount: e.target.value })} style={cell} /></td>
                  <td style={{ padding: 6, fontSize: 12, color: '#6b7280' }}>
                    {b.from_pct === '' ? '' : `${b.from_pct}%${b.to_pct === '' ? ' and above' : ` up to ${b.to_pct}%`}: `}
                    {b.amount === '' ? '—' : Number(b.amount) === 0 ? 'no commission' : b.type === 'fixed' ? `₹${Number(b.amount).toLocaleString('en-IN')}` : `${b.amount}% of ${b.type === 'pct_sales' ? 'sales' : 'salary'}`}
                  </td>
                  <td style={{ padding: 6, width: 80 }}>{!disabled && <button type="button" style={smallBtn} onClick={() => setBands(bs => bs.filter((_, n) => n !== i))}>Remove</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!disabled && (
            <button type="button" style={addBtn}
              onClick={() => setBands(bs => { const last = bs[bs.length - 1]; return [...bs, { from_pct: last?.to_pct || '', to_pct: '', type: 'pct_salary', amount: '' }]; })}>
              + Add band
            </button>
          )}
        </>
      )}
      {problems.length > 0 && (
        <ul style={{ margin: '10px 0 0', paddingLeft: 18, fontSize: 12, color: '#b45309' }}>{problems.map(p => <li key={p}>{p}</li>)}</ul>
      )}
      {rule && !saved && <div style={{ fontSize: 12, color: '#b45309', marginTop: 8 }}>Not saved yet — what is shown is a starting layout from your sheet. Check it and save.</div>}
      {msg && <div style={{ fontSize: 12, color: '#065f46', marginTop: 8 }}>{msg}</div>}
    </div>
  );
}

function Row({ label, hint, children }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, padding: '12px 0', borderTop: '1px solid #f5f5f8', alignItems: 'center', flexWrap: 'wrap' }}>
      <div style={{ maxWidth: 520 }}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>{label}</div>
        {hint && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 2 }}>{hint}</div>}
      </div>
      <div>{children}</div>
    </div>
  );
}

export default function SalesSettings() {
  const { readOnly } = usePageAccess();
  const toast = useToast();
  const [full, setFull] = useState(null);
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const pick = d => ({
    quotation_validity_days: d?.quotation_validity_days ?? 30, default_tax_rate: d?.default_tax_rate ?? 18,
    quotation_prefix: d?.quotation_prefix || 'QT', order_prefix: d?.order_prefix || 'SO',
    require_approval_above: d?.require_approval_above ?? '', auto_invoice_on_delivery: !!d?.auto_invoice_on_delivery,
  });
  const cleanPrefix = v => String(v || '').toUpperCase().replace(/[^A-Z0-9/]/g, '').slice(0, 12);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  useEffect(() => {
    api.get('/sales/settings').then(r => { setFull(r.data || {}); setForm(pick(r.data)); })
      .catch(() => toast.error('Could not load Sales Settings'));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty = form && full && JSON.stringify(form) !== JSON.stringify(pick(full));
  const save = async () => {
    const days = Number(form.quotation_validity_days); const tax = Number(form.default_tax_rate);
    if (!(days >= 1 && days <= 365)) return toast.error('Validity must be 1 to 365 days');
    if (!(tax >= 0 && tax <= 28)) return toast.error('Tax rate must be between 0 and 28%');
    const qp = cleanPrefix(form.quotation_prefix), op = cleanPrefix(form.order_prefix);
    if (!qp || !op) return toast.error('Number prefixes may use letters, digits and / only');
    const limit = form.require_approval_above === '' ? null : Number(form.require_approval_above);
    if (limit != null && !(limit > 0)) return toast.error('Approval limit must be more than 0, or blank for none');
    setSaving(true);
    try {
      const body = { ...full, quotation_validity_days: days, default_tax_rate: tax, quotation_prefix: qp, order_prefix: op,
        require_approval_above: limit, auto_invoice_on_delivery: !!form.auto_invoice_on_delivery };
      const { data } = await api.put('/sales/settings', body);
      setFull(data || body); setForm(pick(data || body));
      toast.success('Sales settings saved');
    } catch (e) { toast.error(e.response?.data?.error || 'Save failed'); } finally { setSaving(false); }
  };

  return (
    <PageShell dock={
      <PageHero icon={Settings} eyebrow="Sales" title="Sales Settings"
        subtitle="Quotation defaults, document numbers, approval limit, invoicing on delivery and commission rules"
        actions={!readOnly && form && <button className="plh-cta" onClick={save} disabled={!dirty || saving}>{saving ? 'Saving…' : 'Save changes'}</button>} />
    }>
      {readOnly && <ReadOnlyBanner />}
      {!form ? <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Loading…</div> : (
        <>
        <div style={card}>
          <Row label="Quotation valid for" hint="Sets “Valid until” on a new quotation. It can still be changed on the quotation.">
            <span><input type="number" min={1} max={365} style={input} value={form.quotation_validity_days} disabled={readOnly}
              onChange={e => setForm(f => ({ ...f, quotation_validity_days: e.target.value }))} /> days</span>
          </Row>
          <Row label="Default tax rate" hint="The GST % a new quotation starts with.">
            <span><input type="number" min={0} max={28} step="0.01" style={input} value={form.default_tax_rate} disabled={readOnly}
              onChange={e => setForm(f => ({ ...f, default_tax_rate: e.target.value }))} /> %</span>
          </Row>
        </div>
        <div style={{ ...card, marginTop: 16 }}>
          <Row label="Quotation number prefix" hint={`Next quotation: ${cleanPrefix(form.quotation_prefix) || 'QT'}-0001 style. Existing numbers are not changed.`}>
            <input style={input} value={form.quotation_prefix} maxLength={12} disabled={readOnly} onChange={e => set('quotation_prefix', e.target.value.toUpperCase())} />
          </Row>
          <Row label="Sales order number prefix" hint={`Next order: ${cleanPrefix(form.order_prefix) || 'SO'}-0001 style. Existing numbers are not changed.`}>
            <input style={input} value={form.order_prefix} maxLength={12} disabled={readOnly} onChange={e => set('order_prefix', e.target.value.toUpperCase())} />
          </Row>
        </div>
        <div style={{ ...card, marginTop: 16 }}>
          <Row label="Approval needed above" hint="A quotation whose total is above this needs a sales manager's approval (Pricing Engine → Approvals) before it can be sent or turned into an order. Blank = no limit. Lines priced below their price list's minimum always need approval.">
            <span>₹ <input type="number" min={1} style={{ ...input, width: 160 }} value={form.require_approval_above} disabled={readOnly} placeholder="No limit"
              onChange={e => set('require_approval_above', e.target.value)} /></span>
          </Row>
          <Row label="Invoice automatically on delivery" hint="When an order is marked delivered (or its delivery stop is completed), the invoice for what has shipped is raised straight away. If it cannot be (nothing shipped from stock, credit limit …) the delivery still stands and the reason is shown.">
            <input type="checkbox" checked={form.auto_invoice_on_delivery} disabled={readOnly} onChange={e => set('auto_invoice_on_delivery', e.target.checked)} />
          </Row>
        </div>
        <CommissionRules toast={toast} />
        </>
      )}
    </PageShell>
  );
}
