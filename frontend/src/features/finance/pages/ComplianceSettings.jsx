// Finance → Tax & Compliance settings (rebuilt 1 Dec 26; split into sections 2 Dec 26
// so Finance → Settings can open each one from its own row).
//
// Before: saved to settings key 'compliance' — the QC/ISO permission module
// the Finance role holds no grant on, so Finance could neither load nor save;
// GSTIN and TAN were a second copy of the company profile that nothing read
// (Form 16A / 27D / 138 read the profile and printed TAN_NOT_CONFIGURED); PF /
// ESIC / PT / LWF duplicated Payroll's statutory settings; the due days,
// alerts, retention years and "auto-prepare" switches were never read by any
// code; Cancel navigated to a page key that is no longer a page.
// Now: every setting here is read by something (calendar, alerts, invoices).
//
// The server REPLACES the tax_compliance blob on save, so each section saves
// its own keys on top of the latest stored values (re-read just before the
// save) — saving one section never puts back an old value of another.
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Save, ExternalLink, AlertCircle } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { useAuth } from '@/context/AuthContext';
import { Card, Note, errText } from '../components/tax/taxUi';
import '../components/settings/financeSettings.css';

const DEFAULTS = { gst_filing_frequency: 'Monthly', gstr1_due_day: 11, gstr3b_due_day: 20, tds_payment_due_day: 7, einvoice_enabled: false, alert_gst_due: true, alert_tds_due: true };
const fetchTax = () => api.get('/settings/tax_compliance').then(r => ({ ...DEFAULTS, ...(r.data && typeof r.data === 'object' ? r.data : {}) }));

/** One tax section's form state; `keys` are the settings it edits and saves. */
function useTaxSection(keys, onSaved) {
  const toast = useToast();
  const { hasPermission, role } = useAuth();
  const canEdit = role === 'super_admin' || role === 'admin' || (typeof hasPermission === 'function' ? hasPermission('finance', 'edit') : true);
  const [saved, setSaved] = useState(DEFAULTS);
  const [s, setS] = useState(DEFAULTS);
  const [loadErr, setLoadErr] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetchTax().then(v => { setS(v); setSaved(v); })
      .catch(e => setLoadErr(errText(e, 'Could not load the saved settings — showing defaults. Saving is disabled so they are not overwritten.')));
  }, []);

  const set = useCallback((k, v) => setS(p => ({ ...p, [k]: v })), []);
  const dirty = keys.some(k => s[k] !== saved[k]);
  const save = async () => {
    setSaving(true);
    try {
      const latest = await fetchTax();
      await api.post('/settings/tax_compliance', { ...latest, ...Object.fromEntries(keys.map(k => [k, s[k]])) });
      const v = await fetchTax(); setS(v); setSaved(v);
      toast.success('Tax settings saved');
      onSaved?.();
    } catch (e) { toast.error(errText(e, 'Failed to save settings')); } finally { setSaving(false); }
  };
  return { s, set, canEdit, loadErr, dirty, saving, save, discard: () => setS(saved) };
}

function SectionShell({ t, children }) {
  return (
    <>
      {t.loadErr && <Note tone="danger" icon={AlertCircle}>{t.loadErr}</Note>}
      {!t.canEdit && <Note>You can view this setting. Changing it needs Finance edit access.</Note>}
      {children}
      {t.canEdit && (
        <div className="fset-actions">
          <button type="button" className="pulse-btn-secondary" disabled={!t.dirty || t.saving} onClick={t.discard}>Discard changes</button>
          <button type="button" className="pulse-btn-primary" disabled={!t.dirty || t.saving || !!t.loadErr} onClick={t.save}><Save size={14} /> {t.saving ? 'Saving…' : 'Save'}</button>
        </div>
      )}
    </>
  );
}

const dayInput = (t, k, label, hint, disabled) => (
  <div>
    <label className="tax-lbl" htmlFor={k}>{label}</label>
    <input id={k} className="tax-input" type="number" min="1" max="28" disabled={!t.canEdit || disabled} value={t.s[k] ?? ''} onChange={e => t.set(k, e.target.value === '' ? '' : Number(e.target.value))} />
    {hint && <div className="tax-card-sub" style={{ marginTop: 4 }}>{hint}</div>}
  </div>
);
const toggleInput = (t, k, label, hint) => (
  <div>
    <label className="tax-toggle"><input type="checkbox" disabled={!t.canEdit} checked={!!t.s[k]} onChange={e => t.set(k, e.target.checked)} /> {label}</label>
    {hint && <div className="tax-card-sub" style={{ marginTop: 4, marginLeft: 24 }}>{hint}</div>}
  </div>
);

/** Company GSTIN / PAN / TAN — read from the company profile, edited there. */
export function TaxRegistrationsSection() {
  const navigate = useNavigate();
  const [ids, setIds] = useState(undefined);
  useEffect(() => { api.get('/gst/company-tax-ids').then(r => setIds(r.data)).catch(() => setIds(null)); }, []);
  const idBox = (k, label) => (
    <div className="tax-id"><div className="k">{label}</div><div className={`v${['gstin', 'pan', 'tan'].includes(k) ? ' tax-mono' : ''}${ids?.[k] ? '' : ' missing'}`}>{ids?.[k] || 'Not set'}</div></div>
  );
  return (
    <>
      <div className="fset-body-head">
        <div className="tax-card-sub">Printed on returns, Form 16A / 27D and e-invoices. Kept in one place — the company profile.</div>
        <button type="button" className="pulse-btn-secondary" onClick={() => navigate('/CompanyProfile')}><ExternalLink size={14} /> Edit in Company Profile</button>
      </div>
      {ids === null && <Note tone="danger" icon={AlertCircle}>Could not load the company tax registrations.</Note>}
      <div className="tax-id-row">
        {idBox('name', 'Legal name')}{idBox('gstin', 'GSTIN')}{idBox('pan', 'PAN')}{idBox('tan', 'TAN')}{idBox('state', 'State')}
      </div>
      {ids && !ids.tan && <div style={{ marginTop: 12 }}><Note tone="danger" icon={AlertCircle}>TAN is missing — Form 16A, Form 27D and the Form 138 extract cannot be generated until it is set.</Note></div>}
      {ids?.gstin && ids.state_code && ids.gstin.slice(0, 2) !== String(ids.state_code).padStart(2, '0') && (
        <div style={{ marginTop: 12 }}><Note icon={AlertCircle}>The GSTIN starts with state code {ids.gstin.slice(0, 2)} but the company state code is {ids.state_code}. Check the company profile.</Note></div>
      )}
    </>
  );
}

export function GstReturnsSection({ onSaved }) {
  const t = useTaxSection(['gst_filing_frequency', 'gstr1_due_day', 'gstr3b_due_day'], onSaved);
  const quarterly = t.s.gst_filing_frequency === 'Quarterly';
  return (
    <SectionShell t={t}>
      <div className="tax-card-sub" style={{ marginBottom: 10 }}>Drives the due dates on the Tax Calendar and the GST due alerts.</div>
      <div className="tax-settings-grid">
        <div>
          <label className="tax-lbl" htmlFor="freq">Filing frequency</label>
          <select id="freq" className="tax-select" disabled={!t.canEdit} value={t.s.gst_filing_frequency} onChange={e => t.set('gst_filing_frequency', e.target.value)}>
            <option value="Monthly">Monthly</option>
            <option value="Quarterly">Quarterly (QRMP — turnover up to ₹5 crore)</option>
          </select>
        </div>
        {dayInput(t, 'gstr1_due_day', 'GSTR-1 due day', quarterly ? 'QRMP: 13th of the month after the quarter' : 'Day of the following month (normally the 11th)', quarterly)}
        {dayInput(t, 'gstr3b_due_day', 'GSTR-3B due day', quarterly ? 'QRMP: 22nd / 24th after the quarter (22nd shown)' : 'Day of the following month (normally the 20th)', quarterly)}
      </div>
    </SectionShell>
  );
}

export function EInvoiceSection({ onSaved }) {
  const t = useTaxSection(['einvoice_enabled'], onSaved);
  return (
    <SectionShell t={t}>
      {toggleInput(t, 'einvoice_enabled', 'e-Invoicing applies to this company', 'Required when aggregate turnover crossed ₹5 crore in any year since 2017-18. Shows the e-Invoice action on sales invoices.')}
    </SectionShell>
  );
}

export function TdsSection({ onSaved }) {
  const t = useTaxSection(['tds_payment_due_day'], onSaved);
  return (
    <SectionShell t={t}>
      <div className="tax-card-sub" style={{ marginBottom: 10 }}>Drives the TDS deposit dates on the Tax Calendar and the deposit alerts.</div>
      <div className="tax-settings-grid">
        {dayInput(t, 'tds_payment_due_day', 'TDS / TCS deposit due day', 'Day of the following month (normally the 7th). March deductions are always due 30 April.')}
      </div>
    </SectionShell>
  );
}

export function AlertsSection({ onSaved }) {
  const t = useTaxSection(['alert_gst_due', 'alert_tds_due'], onSaved);
  return (
    <SectionShell t={t}>
      <div className="tax-card-sub" style={{ marginBottom: 10 }}>In-app notifications, once a day at 09:20, to everyone with Finance edit access. PF, ESIC, PT and LWF are Payroll → Settings (statutory).</div>
      <div className="tax-settings-grid">
        {toggleInput(t, 'alert_gst_due', 'GSTR-1 / GSTR-3B not filed — from 5 days before the due date')}
        {toggleInput(t, 'alert_tds_due', 'TDS not deposited — from 3 days before the deposit date')}
      </div>
    </SectionShell>
  );
}

/** All tax sections stacked — kept for any direct use of the old page. */
export default function ComplianceSettings() {
  return (
    <div className="tax-root fset-root">
      <Card title="Company tax registrations"><TaxRegistrationsSection /></Card>
      <Card title="GST returns"><GstReturnsSection /></Card>
      <Card title="e-Invoicing"><EInvoiceSection /></Card>
      <Card title="TDS / TCS"><TdsSection /></Card>
      <Card title="Due-date alerts"><AlertsSection /></Card>
    </div>
  );
}
