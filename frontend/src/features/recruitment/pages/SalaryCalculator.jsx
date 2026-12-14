/**
 * Recruitment → Offer & Onboarding → Salary Calculator (owner, 9 Dec 26).
 *
 * What HR uses while negotiating with a candidate, in place of the Excel sheets
 * ("New Package", "50% of Gross as Basic"). HR enters ONE monthly figure — the
 * Basic, the Gross, or the take-home the candidate expects — and the page shows
 * the whole breakup (Basic, HRA, allowance, PF, ESI, PT, gratuity, EL, bonus),
 * the CTC, the take-home, the hike over the last salary and, for a salesperson,
 * the variable pay and target from the commission rules (Sales → Settings).
 *
 * The percentages are company settings (Settings button; HR manager / payroll
 * admin / admin). Statutory figures come from the payroll engine
 * (POST /offer-calculator/compute), so the offer matches the first payslip.
 * The same split prices every new salary in payroll (structure "Salary
 * Calculator split", kept in step when these settings are saved).
 * Print gives a clean one-page sheet to share with the candidate.
 */
import { useEffect, useRef, useState } from 'react';
import { Calculator, Printer, Settings as SettingsIcon } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { formatDate } from '@/utils/dateFormatter';

const inr = (n) => (n == null ? '—' : `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`);
const lakhs = (n) => `₹${(Number(n || 0) / 100000).toLocaleString('en-IN', { maximumFractionDigits: 2 })} L`;
const crore = (n) => `₹${(Number(n || 0) / 1e7).toLocaleString('en-IN', { maximumFractionDigits: 2 })} Cr`;
const pct = (p) => (p == null ? '—' : `${p > 0 ? '+' : ''}${p}%`);
const card = { background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, padding: 16 };
const field = { padding: '7px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, background: '#fff', width: '100%', boxSizing: 'border-box' };
const label = { display: 'block', fontSize: 12, color: '#6b7280', fontWeight: 600, marginBottom: 4 };
const th = { padding: '8px 10px', fontSize: 11, color: '#6b7280', textAlign: 'right', textTransform: 'uppercase', fontWeight: 700 };
const td = { padding: '7px 10px', fontSize: 13, textAlign: 'right', borderTop: '1px solid #f3f4f6' };
const tdL = { ...td, textAlign: 'left' };
const btn = { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '8px 14px', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer' };
const primary = { ...btn, border: 'none', background: '#6B3FDB', color: '#fff' };
const secondary = { ...btn, border: '1px solid #e5e7eb', background: '#fff', color: '#374151' };
const FROM = { take_home: 'Take-home they expect', gross: 'Gross', basic: 'Basic' };

const PRINT_CSS = `@media print {
  body * { visibility: hidden !important; }
  #salary-offer-sheet, #salary-offer-sheet * { visibility: visible !important; }
  #salary-offer-sheet { position: absolute; left: 0; top: 0; width: 100%; padding: 0 12px; }
  .no-print { display: none !important; }
}`;

function OfferSettings({ data, onSaved, onClose }) {
  const toast = useToast();
  const [s, setS] = useState(() => JSON.parse(JSON.stringify(data.settings)));
  const [saving, setSaving] = useState(false);
  const ro = !data.can_edit;
  const set = (k, v) => setS((x) => ({ ...x, [k]: v }));
  const setWage = (i, patch) => setS((x) => ({ ...x, min_wages: x.min_wages.map((w, n) => (n === i ? { ...w, ...patch } : w)) }));
  const save = async () => {
    setSaving(true);
    try {
      const body = { ...s, min_wages: s.min_wages.map((w) => ({ label: w.label, amount: Number(w.amount) })) };
      const r = await api.put('/offer-calculator/settings', { settings: body });
      toast.success('Calculator settings saved'); onSaved(r.data.settings);
    } catch (e) { toast.error(e?.response?.data?.error || 'Could not save'); } finally { setSaving(false); }
  };
  const num = (k, props = {}) => <input type="number" aria-label={k} value={s[k]} disabled={ro} onChange={(e) => set(k, e.target.value)} style={{ ...field, width: 100 }} {...props} />;
  return (
    <div style={{ ...card, marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <div>
          <div style={{ fontWeight: 700, fontSize: 15 }}>Calculator settings</div>
          <div style={{ fontSize: 12, color: '#6b7280' }}>{ro ? 'Only the HR manager, payroll admin or an admin can change these.' : 'One split for offers and payroll: saving here also updates the payroll structure “Salary Calculator split” (Payroll → Salary Structure), which every new salary uses. PF, ESI and PT follow the payroll rules.'}</div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {!ro && <button type="button" style={primary} onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button>}
          <button type="button" style={secondary} onClick={onClose}>Close</button>
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 14, fontSize: 13 }}>
        <div><span style={label}>Basic + DA</span>{num('basic_pct_of_gross', { min: 1, max: 100 })} % of gross</div>
        <div><span style={label}>HRA</span>{num('hra_pct_of_basic', { min: 0, max: 100 })} % of Basic</div>
        <div><span style={label}>The rest of gross is called</span><input aria-label="balance label" value={s.balance_label} disabled={ro} onChange={(e) => set('balance_label', e.target.value)} style={field} /></div>
        <div><span style={label}>Earned leave</span>{num('el_days_per_month', { min: 0, max: 5, step: 0.1 })} days a month, a day ={' '}
          <select aria-label="EL base" value={s.el_base} disabled={ro} onChange={(e) => set('el_base', e.target.value)} style={{ ...field, width: 'auto' }}><option value="gross">Gross</option><option value="basic">Basic</option></select> ÷{' '}
          <select aria-label="EL divisor" value={s.el_divisor} disabled={ro} onChange={(e) => set('el_divisor', Number(e.target.value))} style={{ ...field, width: 'auto' }}>{[26, 30, 31].map((d) => <option key={d} value={d}>{d}</option>)}</select>
        </div>
        <div><span style={label}>Bonus</span>{num('bonus_pct', { min: 0, max: 100, step: 0.01 })} % of{' '}
          <select aria-label="bonus base" value={s.bonus_base} disabled={ro} onChange={(e) => set('bonus_base', e.target.value)} style={{ ...field, width: 'auto' }}><option value="basic">Basic</option><option value="gross">Gross</option></select>
        </div>
        <div><span style={label}>Count in CTC</span>
          <label style={{ marginRight: 14 }}><input type="checkbox" checked={s.include_el} disabled={ro} onChange={(e) => set('include_el', e.target.checked)} /> Earned leave</label>
          <label><input type="checkbox" checked={s.include_bonus} disabled={ro} onChange={(e) => set('include_bonus', e.target.checked)} /> Bonus</label>
        </div>
      </div>
      <div style={{ marginTop: 14 }}>
        <span style={label}>Minimum wages — Basic + DA is never below the category chosen (₹ a month)</span>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {s.min_wages.map((w, i) => (
            <div key={i} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input aria-label={`wage ${i + 1} name`} value={w.label} disabled={ro} onChange={(e) => setWage(i, { label: e.target.value })} style={{ ...field, width: 130 }} />
              <input aria-label={`wage ${i + 1} amount`} type="number" value={w.amount} disabled={ro} onChange={(e) => setWage(i, { amount: e.target.value })} style={{ ...field, width: 100 }} />
              {!ro && <button type="button" style={{ ...secondary, padding: '6px 10px' }} onClick={() => setS((x) => ({ ...x, min_wages: x.min_wages.filter((_, n) => n !== i) }))}>×</button>}
            </div>
          ))}
          {!ro && <button type="button" style={secondary} onClick={() => setS((x) => ({ ...x, min_wages: [...x.min_wages, { label: '', amount: '' }] }))}>+ Add</button>}
        </div>
      </div>
      <div style={{ fontSize: 12, color: '#6b7280', marginTop: 12 }}>Variable pay and targets for salespeople come from Sales → Settings → Commission rules.</div>
    </div>
  );
}

export default function SalaryCalculator() {
  const toast = useToast();
  const [cfg, setCfg] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  const [form, setForm] = useState({ candidate: '', role: '', is_sales: false, from: 'take_home', amount: '', skill: '',
    current_fixed_annual: '', current_variable_annual: '', current_take_home_monthly: '' });
  const [res, setRes] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  useEffect(() => {
    api.get('/offer-calculator/settings').then((r) => setCfg(r.data)).catch((e) => toast.error(e?.response?.data?.error || 'Could not load the calculator'));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Work it out as HR types (a short pause first).
  useEffect(() => {
    if (!(Number(form.amount) > 0)) { setRes(null); setErr(null); return undefined; }
    const my = ++seq.current;
    const t = setTimeout(async () => {
      setBusy(true);
      try {
        const lakh = (v) => (v === '' ? 0 : Number(v) * 100000);
        const r = await api.post('/offer-calculator/compute', {
          from: form.from, amount: Number(form.amount), skill: form.skill, is_sales: form.is_sales,
          current_fixed_annual: lakh(form.current_fixed_annual), current_variable_annual: lakh(form.current_variable_annual),
          current_take_home_monthly: Number(form.current_take_home_monthly) || 0,
        });
        if (my === seq.current) { setRes(r.data); setErr(null); }
      } catch (e) { if (my === seq.current) { setRes(null); setErr(e?.response?.data?.error || 'Could not work it out'); } }
      finally { if (my === seq.current) setBusy(false); }
    }, 400);
    return () => clearTimeout(t);
  }, [form.from, form.amount, form.skill, form.is_sales, form.current_fixed_annual, form.current_variable_annual, form.current_take_home_monthly, cfg]);

  const m = res?.monthly; const a = res?.annual; const s = res?.settings;
  const row = (name, key, opts = {}) => (m && (opts.always || m[key]) ? (
    <tr key={key} style={opts.bold ? { fontWeight: 700, background: '#fafafa' } : undefined}>
      <td style={tdL}>{name}</td><td style={td}>{inr(m[key])}</td><td style={td}>{inr(a[key])}</td>
    </tr>
  ) : null);
  const h = res?.hike;
  const hasCurrent = h && (h.current_total_annual > 0 || h.current_take_home_monthly > 0);

  return (
    <div>
      <style>{PRINT_CSS}</style>
      <div className="no-print" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 8 }}><Calculator size={18} color="#6B3FDB" /> Salary Calculator</h2>
        <span style={{ fontSize: 12, color: '#6b7280' }}>Enter one monthly figure — everything else is worked out. For negotiating an offer; nothing is saved.</span>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          {cfg && <button type="button" style={secondary} onClick={() => setShowSettings((v) => !v)}><SettingsIcon size={14} /> Settings</button>}
          <button type="button" style={primary} onClick={() => window.print()} disabled={!res}><Printer size={14} /> Print / PDF for the candidate</button>
        </div>
      </div>

      {showSettings && cfg && <div className="no-print"><OfferSettings data={cfg} onClose={() => setShowSettings(false)} onSaved={(st) => { setCfg((c) => ({ ...c, settings: st })); setShowSettings(false); }} /></div>}

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(280px, 340px) 1fr', gap: 16, alignItems: 'start' }}>
        <div className="no-print" style={card}>
          <div style={{ display: 'grid', gap: 12 }}>
            <div><span style={label}>Candidate (for the printout)</span><input aria-label="Candidate" value={form.candidate} onChange={(e) => set('candidate', e.target.value)} style={field} placeholder="Name" /></div>
            <div><span style={label}>Position</span><input aria-label="Position" value={form.role} onChange={(e) => set('role', e.target.value)} style={field} placeholder="e.g. Sales Executive" /></div>
            <label style={{ fontSize: 13 }}><input type="checkbox" checked={form.is_sales} onChange={(e) => set('is_sales', e.target.checked)} /> Salesperson (show variable pay and target)</label>
            <div>
              <span style={label}>Work out from</span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {Object.entries(FROM).map(([k, l]) => (
                  <button key={k} type="button" onClick={() => set('from', k)}
                    style={{ ...btn, padding: '6px 10px', fontSize: 12, border: `1px solid ${form.from === k ? '#6B3FDB' : '#e5e7eb'}`, background: form.from === k ? '#f5f3ff' : '#fff', color: form.from === k ? '#6B3FDB' : '#374151' }}>{l}</button>
                ))}
              </div>
            </div>
            <div><span style={label}>{FROM[form.from]} — ₹ per month</span><input aria-label="Monthly amount" type="number" min="0" value={form.amount} onChange={(e) => set('amount', e.target.value)} style={{ ...field, fontSize: 16, fontWeight: 700 }} placeholder="e.g. 45000" /></div>
            <div><span style={label}>Minimum wage category</span>
              <select aria-label="Minimum wage category" value={form.skill} onChange={(e) => set('skill', e.target.value)} style={field}>
                <option value="">Not needed (salary well above it)</option>
                {(cfg?.settings?.min_wages || []).map((w) => <option key={w.label} value={w.label}>{w.label} — {inr(w.amount)}</option>)}
              </select>
            </div>
            <div style={{ borderTop: '1px solid #f3f4f6', paddingTop: 10, fontSize: 12, fontWeight: 700, color: '#374151' }}>Their last salary (for the hike)</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <div><span style={label}>Fixed (₹ lakh / year)</span><input aria-label="Current fixed" type="number" min="0" step="0.01" value={form.current_fixed_annual} onChange={(e) => set('current_fixed_annual', e.target.value)} style={field} /></div>
              <div><span style={label}>Variable (₹ lakh / year)</span><input aria-label="Current variable" type="number" min="0" step="0.01" value={form.current_variable_annual} onChange={(e) => set('current_variable_annual', e.target.value)} style={field} /></div>
            </div>
            <div><span style={label}>Take-home (₹ / month)</span><input aria-label="Current take-home" type="number" min="0" value={form.current_take_home_monthly} onChange={(e) => set('current_take_home_monthly', e.target.value)} style={field} /></div>
          </div>
        </div>

        <div id="salary-offer-sheet">
          {err && <div className="no-print" style={{ ...card, color: '#991b1b', background: '#fef2f2', borderColor: '#fecaca', marginBottom: 12 }}>{err}</div>}
          {!res ? (
            <div className="no-print" style={{ ...card, color: '#9ca3af', textAlign: 'center', padding: 40 }}>{busy ? 'Working out…' : 'Enter a monthly figure on the left.'}</div>
          ) : (
            <>
              <div style={{ ...card, marginBottom: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                  <div>
                    <div style={{ fontSize: 16, fontWeight: 700 }}>Salary breakup{form.candidate ? ` — ${form.candidate}` : ''}</div>
                    {form.role && <div style={{ fontSize: 12, color: '#6b7280' }}>{form.role}</div>}
                  </div>
                  <div style={{ display: 'flex', gap: 16 }}>
                    <div><div style={{ fontSize: 11, color: '#6b7280' }}>Take-home / month</div><div style={{ fontSize: 20, fontWeight: 800, color: '#059669' }}>{inr(m.take_home)}</div></div>
                    <div><div style={{ fontSize: 11, color: '#6b7280' }}>CTC / year</div><div style={{ fontSize: 20, fontWeight: 800, color: '#6B3FDB' }}>{lakhs(a.ctc)}</div></div>
                  </div>
                </div>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead><tr><th style={{ ...th, textAlign: 'left' }}>Particulars</th><th style={th}>Per month</th><th style={th}>Per year</th></tr></thead>
                  <tbody>
                    {row(`Basic + DA (${s.basic_pct_of_gross}% of gross)`, 'basic', { always: true })}
                    {row(`HRA (${s.hra_pct_of_basic}% of Basic)`, 'hra')}
                    {row(s.balance_label, 'balance')}
                    {row('Total gross', 'gross', { bold: true, always: true })}
                    <tr><td colSpan={3} style={{ ...tdL, fontSize: 11, color: '#6b7280', fontWeight: 700, textTransform: 'uppercase' }}>Company pays on top</td></tr>
                    {row('Employer PF', 'employer_pf')}
                    {row('Employer ESI', 'employer_esi')}
                    {row('Labour welfare fund', 'employer_lwf')}
                    {row('Gratuity', 'gratuity')}
                    {row(`Earned leave (${s.el_days_per_month} days a month)`, 'el')}
                    {row(`Bonus (${s.bonus_pct}% of ${s.bonus_base === 'basic' ? 'Basic' : 'gross'})`, 'bonus')}
                    {row('Total CTC', 'ctc', { bold: true, always: true })}
                    <tr><td colSpan={3} style={{ ...tdL, fontSize: 11, color: '#6b7280', fontWeight: 700, textTransform: 'uppercase' }}>Deducted from salary</td></tr>
                    {row('Employee PF', 'employee_pf')}
                    {row('Employee ESI', 'employee_esi')}
                    {row('Professional tax (average)', 'pt')}
                    {row('Take-home (before income tax)', 'take_home', { bold: true, always: true })}
                  </tbody>
                </table>
                {res.notes.length > 0 && <ul className="no-print" style={{ margin: '10px 0 0', paddingLeft: 18, fontSize: 12, color: '#92400e' }}>{res.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
              </div>

              {res.sales && (
                <div style={{ ...card, marginBottom: 12 }}>
                  <div style={{ fontWeight: 700, marginBottom: 8 }}>Variable pay and target</div>
                  {!res.sales.rule_set ? (
                    <div style={{ fontSize: 13, color: '#92400e' }}>The commission rules are not set yet (Sales → Settings → Commission rules), so no variable pay is shown.</div>
                  ) : (
                    <>
                      <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', fontSize: 13, marginBottom: 10 }}>
                        <div><div style={{ fontSize: 11, color: '#6b7280' }}>Variable pay at 100%</div><div style={{ fontSize: 18, fontWeight: 800 }}>{inr(res.sales.variable_annual)} <span style={{ fontSize: 12, fontWeight: 500, color: '#6b7280' }}>/ year ({res.sales.variable_pct}% of fixed)</span></div></div>
                        {res.sales.suggested_target != null && <div><div style={{ fontSize: 11, color: '#6b7280' }}>Yearly sales target</div><div style={{ fontSize: 18, fontWeight: 800 }}>{crore(res.sales.suggested_target)}</div></div>}
                        <div><div style={{ fontSize: 11, color: '#6b7280' }}>Fixed + variable</div><div style={{ fontSize: 18, fontWeight: 800 }}>{lakhs(a.ctc + res.sales.variable_annual)}</div></div>
                      </div>
                      <table style={{ width: '100%', maxWidth: 520, borderCollapse: 'collapse' }}>
                        <thead><tr><th style={{ ...th, textAlign: 'left' }}>Target achieved</th><th style={th}>Sales</th><th style={th}>Variable paid</th></tr></thead>
                        <tbody>{res.sales.pays.map((p) => (
                          <tr key={p.pct}><td style={tdL}>{p.pct}%</td><td style={td}>{p.sales != null ? crore(p.sales) : '—'}</td><td style={{ ...td, fontWeight: 600 }}>{inr(p.amount)}</td></tr>
                        ))}</tbody>
                      </table>
                      <div style={{ fontSize: 12, color: '#6b7280', marginTop: 8 }}>No variable pay below {res.sales.min_pct}% of target; from there it is paid in proportion{res.sales.cap_pct != null ? `, up to ${res.sales.cap_pct}%` : ', with no upper limit'}. Paid once a year with salary.</div>
                    </>
                  )}
                </div>
              )}

              {hasCurrent && (
                <div style={card}>
                  <div style={{ fontWeight: 700, marginBottom: 8 }}>Compared with the last salary</div>
                  <table style={{ width: '100%', maxWidth: 620, borderCollapse: 'collapse' }}>
                    <thead><tr><th style={{ ...th, textAlign: 'left' }} /><th style={th}>Last</th><th style={th}>Offered</th><th style={th}>Hike</th></tr></thead>
                    <tbody>
                      {h.current_fixed_annual > 0 && <tr><td style={tdL}>Fixed (CTC / year)</td><td style={td}>{lakhs(h.current_fixed_annual)}</td><td style={td}>{lakhs(h.new_fixed_annual)}</td><td style={{ ...td, fontWeight: 700 }}>{pct(h.fixed_pct)}</td></tr>}
                      {(h.current_variable_annual > 0 || h.new_variable_annual > 0) && <tr><td style={tdL}>Variable / year</td><td style={td}>{lakhs(h.current_variable_annual)}</td><td style={td}>{lakhs(h.new_variable_annual)}</td><td style={td} /></tr>}
                      {h.current_total_annual > 0 && <tr style={{ fontWeight: 700 }}><td style={tdL}>Total / year</td><td style={td}>{lakhs(h.current_total_annual)}</td><td style={td}>{lakhs(h.new_total_annual)}</td><td style={td}>{pct(h.total_pct)}</td></tr>}
                      {h.current_take_home_monthly > 0 && <tr><td style={tdL}>Take-home / month</td><td style={td}>{inr(h.current_take_home_monthly)}</td><td style={td}>{inr(m.take_home)}</td><td style={{ ...td, fontWeight: 700 }}>{pct(h.take_home_pct)}</td></tr>}
                    </tbody>
                  </table>
                </div>
              )}
              <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 8 }}>Indicative figures as on {formatDate(res.as_of)}. Income tax is not deducted above; it depends on the tax regime and declarations.</div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
