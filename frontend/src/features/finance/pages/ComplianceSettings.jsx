// Finance → Tax & Compliance → Settings (rebuilt 1 Dec 26).
//
// Before: saved to settings key 'compliance' — the QC/ISO permission module
// the Finance role holds no grant on, so Finance could neither load nor save;
// GSTIN and TAN were a second copy of the company profile that nothing read
// (Form 16A / 27D / 138 read the profile and printed TAN_NOT_CONFIGURED); PF /
// ESIC / PT / LWF duplicated Payroll's statutory settings; the due days,
// alerts, retention years and "auto-prepare" switches were never read by any
// code; Cancel navigated to a page key that is no longer a page.
// Now: every setting here is read by something (calendar, alerts, invoices).
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Save, ExternalLink, AlertCircle } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { useAuth } from '@/context/AuthContext';
import { Card, Note, errText } from '../components/tax/taxUi';

const DEFAULTS = { gst_filing_frequency: 'Monthly', gstr1_due_day: 11, gstr3b_due_day: 20, tds_payment_due_day: 7, einvoice_enabled: false, alert_gst_due: true, alert_tds_due: true };

export default function ComplianceSettings() {
  const toast = useToast();
  const navigate = useNavigate();
  const { hasPermission, role } = useAuth();
  const canEdit = role === 'super_admin' || role === 'admin' || (typeof hasPermission === 'function' ? hasPermission('finance', 'edit') : true);
  const [saved, setSaved] = useState(DEFAULTS);
  const [s, setS] = useState(DEFAULTS);
  const [ids, setIds] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.get('/settings/tax_compliance')
      .then(r => { const v = { ...DEFAULTS, ...(r.data && typeof r.data === 'object' ? r.data : {}) }; setS(v); setSaved(v); })
      .catch(e => setLoadErr(errText(e, 'Could not load the saved settings — showing defaults. Saving is disabled so they are not overwritten.')));
    api.get('/gst/company-tax-ids').then(r => setIds(r.data)).catch(() => setIds(null));
  }, []);

  const set = (k, v) => setS(p => ({ ...p, [k]: v }));
  const dirty = JSON.stringify(s) !== JSON.stringify(saved);
  const quarterly = s.gst_filing_frequency === 'Quarterly';
  const save = async () => {
    setSaving(true);
    try {
      await api.post('/settings/tax_compliance', s);
      const r = await api.get('/settings/tax_compliance');
      const v = { ...DEFAULTS, ...(r.data || {}) }; setS(v); setSaved(v);
      toast.success('Tax settings saved');
    } catch (e) { toast.error(errText(e, 'Failed to save settings')); } finally { setSaving(false); }
  };
  const day = (k, label, hint) => (
    <div>
      <label className="tax-lbl" htmlFor={k}>{label}</label>
      <input id={k} className="tax-input" type="number" min="1" max="28" disabled={!canEdit || (quarterly && k !== 'tds_payment_due_day')} value={s[k] ?? ''} onChange={e => set(k, e.target.value === '' ? '' : Number(e.target.value))} />
      {hint && <div className="tax-card-sub" style={{ marginTop: 4 }}>{hint}</div>}
    </div>
  );
  const toggle = (k, label, hint) => (
    <div>
      <label className="tax-toggle"><input type="checkbox" disabled={!canEdit} checked={!!s[k]} onChange={e => set(k, e.target.checked)} /> {label}</label>
      {hint && <div className="tax-card-sub" style={{ marginTop: 4, marginLeft: 24 }}>{hint}</div>}
    </div>
  );
  const idBox = (k, label) => (
    <div className="tax-id"><div className="k">{label}</div><div className={`v${['gstin', 'pan', 'tan'].includes(k) ? ' tax-mono' : ''}${ids?.[k] ? '' : ' missing'}`}>{ids?.[k] || 'Not set'}</div></div>
  );

  return (
    <div className="tax-root">
      {loadErr && <Note tone="danger" icon={AlertCircle}>{loadErr}</Note>}
      {!canEdit && <Note>You can view these settings. Changing them needs Finance edit access.</Note>}

      <Card title="Company tax registrations" sub="Printed on returns, Form 16A / 27D and e-invoices. Kept in one place — the company profile."
        right={<button type="button" className="pulse-btn-secondary" onClick={() => navigate('/CompanyProfile')}><ExternalLink size={14} /> Edit in Company Profile</button>}>
        <div className="tax-id-row">
          {idBox('name', 'Legal name')}{idBox('gstin', 'GSTIN')}{idBox('pan', 'PAN')}{idBox('tan', 'TAN')}{idBox('state', 'State')}
        </div>
        {ids && !ids.tan && <div style={{ marginTop: 12 }}><Note tone="danger" icon={AlertCircle}>TAN is missing — Form 16A, Form 27D and the Form 138 extract cannot be generated until it is set.</Note></div>}
        {ids?.gstin && ids.state_code && ids.gstin.slice(0, 2) !== ids.state_code && (
          <div style={{ marginTop: 12 }}><Note icon={AlertCircle}>The GSTIN starts with state code {ids.gstin.slice(0, 2)} but the company state code is {ids.state_code}. Check the company profile.</Note></div>
        )}
      </Card>

      <Card title="GST returns" sub="Drives the due dates on the Calendar tab and the GST due alerts">
        <div className="tax-settings-grid">
          <div>
            <label className="tax-lbl" htmlFor="freq">Filing frequency</label>
            <select id="freq" className="tax-select" disabled={!canEdit} value={s.gst_filing_frequency} onChange={e => set('gst_filing_frequency', e.target.value)}>
              <option value="Monthly">Monthly</option>
              <option value="Quarterly">Quarterly (QRMP — turnover up to ₹5 crore)</option>
            </select>
          </div>
          {day('gstr1_due_day', 'GSTR-1 due day', quarterly ? 'QRMP: 13th of the month after the quarter' : 'Day of the following month (normally the 11th)')}
          {day('gstr3b_due_day', 'GSTR-3B due day', quarterly ? 'QRMP: 22nd / 24th after the quarter (22nd shown)' : 'Day of the following month (normally the 20th)')}
          {toggle('einvoice_enabled', 'e-Invoicing applies to this company', 'Required when aggregate turnover crossed ₹5 crore in any year since 2017-18. Shows the e-Invoice action on sales invoices.')}
        </div>
      </Card>

      <Card title="TDS / TCS" sub="Drives the TDS deposit dates on the Calendar tab and the deposit alerts">
        <div className="tax-settings-grid">
          {day('tds_payment_due_day', 'TDS / TCS deposit due day', 'Day of the following month (normally the 7th). March deductions are always due 30 April.')}
        </div>
      </Card>

      <Card title="Due-date alerts" sub="In-app notifications, once a day at 09:20, to everyone with Finance edit access">
        <div className="tax-settings-grid">
          {toggle('alert_gst_due', 'GSTR-1 / GSTR-3B not filed — from 5 days before the due date')}
          {toggle('alert_tds_due', 'TDS not deposited — from 3 days before the deposit date')}
        </div>
      </Card>

      <Note>PF, ESIC, Professional Tax and LWF are set in Payroll → Settings (statutory). Lower-deduction certificates are kept on each TDS deductee.</Note>

      {canEdit && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
          <button type="button" className="pulse-btn-secondary" disabled={!dirty || saving} onClick={() => setS(saved)}>Discard changes</button>
          <button type="button" className="pulse-btn-primary" disabled={!dirty || saving || !!loadErr} onClick={save}><Save size={14} /> {saving ? 'Saving…' : 'Save settings'}</button>
        </div>
      )}
    </div>
  );
}
