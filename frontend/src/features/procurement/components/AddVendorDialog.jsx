/**
 * AddVendorDialog — THE one way to add a vendor (14 Dec 26, owner decision).
 *
 * Vendor Center had two: Master "+ Add Vendor" wrote straight into the vendor
 * master as Active with no review, and Registrations "Register Vendor" went
 * through SCM → Quality → Finance → Management. Both buttons now open this
 * dialog. It posts to /vendor-portal/registrations; the vendor is created in
 * the master — with a VND- code and a finance party — when management approves.
 *
 * The field set is the union of the two old forms, so nothing either of them
 * captured is lost. Editing an EXISTING vendor is still done in Master.
 */
import { useState } from 'react';
import { X } from 'lucide-react';
import api from '@/services/api/client';
import VocabSelect from '@/components/core/VocabSelect';
import { VENDOR_TYPES, INDIAN_STATES } from './vendorFormOptions';


const EMPTY = {
  vendor_name: '', vendor_type: '', category: 'Raw Materials', products_services: '',
  gstin: '', pan: '', msme_status: false, udyam_number: '', iec: '', cin: '',
  bank_name: '', account_number: '', ifsc: '',
  contact_person: '', email: '', phone: '', website: '',
  address: '', city: '', state: '', country: 'India', pincode: '',
  lead_time_days: 14, credit_limit: '', payment_terms_days: '',
  iso_certificates: '', quality_docs_link: '', nda_signed: false, technical_capability: '',
  annual_turnover: '', num_employees: '', year_established: '',
};

const overlay = { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1100 };
const panel = { background: '#fff', borderRadius: 16, padding: 28, width: 'min(760px, 96vw)', maxHeight: '92vh', overflowY: 'auto', boxShadow: '0 20px 60px rgba(0,0,0,0.2)' };
const inp = { width: '100%', padding: '8px 11px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 13, outline: 'none', boxSizing: 'border-box' };
const lbl = { display: 'block', fontSize: 12, fontWeight: 600, color: '#374151', marginBottom: 5 };
const sectionTitle = { fontSize: 12, fontWeight: 700, color: 'var(--color-primary, #6B3FDB)', textTransform: 'uppercase', letterSpacing: '0.5px', margin: '4px 0 12px' };
const grid = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 22 };

export default function AddVendorDialog({ onClose, onSubmitted }) {
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const text = (label, key, ph = '', type = 'text', full = false) => (
    <div style={full ? { gridColumn: '1 / -1' } : undefined}>
      <label style={lbl}>{label}</label>
      <input type={type} style={inp} value={form[key] ?? ''} placeholder={ph} onChange={e => set(key, e.target.value)} />
    </div>
  );
  const area = (label, key, ph = '') => (
    <div style={{ gridColumn: '1 / -1' }}>
      <label style={lbl}>{label}</label>
      <textarea rows={2} style={{ ...inp, resize: 'vertical' }} value={form[key] ?? ''} placeholder={ph} onChange={e => set(key, e.target.value)} />
    </div>
  );
  const check = (label, key) => (
    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#374151', cursor: 'pointer', paddingTop: 22 }}>
      <input type="checkbox" checked={!!form[key]} onChange={e => set(key, e.target.checked)} style={{ accentColor: '#6B3FDB', width: 14, height: 14 }} />
      {label}
    </label>
  );

  async function submit() {
    setError('');
    if (!form.vendor_name.trim()) { setError('Vendor name is required.'); return; }
    if (!form.email.trim()) { setError('Vendor e-mail is required — purchase orders and RFQs are sent to it.'); return; }
    setSaving(true);
    try {
      const { data } = await api.post('/vendor-portal/registrations', form);
      onSubmitted?.(data);
    } catch (e) {
      setError(e.response?.data?.error || e.message || 'Could not send the vendor for approval.');
    } finally { setSaving(false); }
  }

  return (
    <div style={overlay} role="dialog" aria-modal="true" aria-labelledby="add-vendor-title">
      <div style={panel}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <h2 id="add-vendor-title" style={{ margin: 0, fontSize: 18, fontWeight: 700, color: '#1f2937' }}>Add Vendor</h2>
          <button type="button" aria-label="Close" onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#9ca3af' }}><X size={20} /></button>
        </div>
        <p style={{ margin: '0 0 18px', fontSize: 13, color: '#6b7280' }}>
          The vendor is sent for approval — SCM → Quality → Finance → Management — and appears in the vendor master once management approves it.
        </p>
        {error && <div role="alert" style={{ marginBottom: 14, padding: '10px 14px', background: '#fee2e2', border: '1px solid #fecaca', borderRadius: 8, fontSize: 13, color: '#991b1b' }}>{error}</div>}

        <div style={sectionTitle}>Basic info</div>
        <div style={grid}>
          {text('Vendor Name *', 'vendor_name', 'Company / trade name')}
          <div>
            <label style={lbl}>Category</label>
            <VocabSelect vocab="vendor-categories" selectStyle={inp} value={form.category} onChange={v => set('category', v)} />
          </div>
          <div>
            <label style={lbl}>Vendor Type</label>
            <select style={inp} value={form.vendor_type} onChange={e => set('vendor_type', e.target.value)}>
              <option value="">-- Select Type --</option>
              {VENDOR_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
          {text('Website', 'website', 'https://')}
          {area('Products / Services', 'products_services', 'What this vendor supplies')}
        </div>

        <div style={sectionTitle}>Contact & address</div>
        <div style={grid}>
          {text('Contact Person', 'contact_person')}
          {text('Email *', 'email', 'email@company.com', 'email')}
          {text('Phone', 'phone', '+91 98765 43210')}
          {text('City', 'city')}
          <div>
            <label style={lbl}>State</label>
            <select style={inp} value={form.state} onChange={e => set('state', e.target.value)}>
              <option value="">-- Select State --</option>
              {INDIAN_STATES.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          {text('Country', 'country')}
          {text('Pincode', 'pincode', '560001')}
          {area('Address', 'address', 'Full address')}
        </div>

        <div style={sectionTitle}>GST & compliance</div>
        <div style={grid}>
          {text('GSTIN', 'gstin', '27AABCT3518Q1ZV')}
          {text('PAN', 'pan', 'AABCT3518Q')}
          {text('Udyam / MSME No.', 'udyam_number', 'UDYAM-XX-00-0000000')}
          {check('MSME registered', 'msme_status')}
          {text('IEC', 'iec', 'Import-Export Code')}
          {text('CIN', 'cin', 'U00000XX0000PTC000000')}
        </div>

        <div style={sectionTitle}>Bank details</div>
        <div style={grid}>
          {text('Bank Name', 'bank_name')}
          {text('Account Number', 'account_number')}
          {text('IFSC', 'ifsc', 'HDFC0001234')}
        </div>

        <div style={sectionTitle}>Commercial terms</div>
        <div style={grid}>
          {text('Lead Time (days)', 'lead_time_days', '14', 'number')}
          {text('Credit Limit (₹)', 'credit_limit', '0', 'number')}
          {text('Payment Terms (days)', 'payment_terms_days', 'Default from settings', 'number')}
        </div>

        <div style={sectionTitle}>Capability & documents</div>
        <div style={grid}>
          {text('ISO Certificates', 'iso_certificates', 'ISO 9001:2015, …')}
          {text('Quality Docs (Drive link)', 'quality_docs_link', 'https://drive.google.com/…')}
          {text('Annual Turnover (₹)', 'annual_turnover', '', 'number')}
          {text('Number of Employees', 'num_employees', '', 'number')}
          {text('Year Established', 'year_established', 'e.g. 2011', 'number')}
          {check('NDA signed', 'nda_signed')}
          {area('Technical Capability', 'technical_capability', 'Machines, processes, capacity…')}
        </div>

        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button type="button" className="pulse-btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="pulse-btn-primary" onClick={submit} disabled={saving} style={{ opacity: saving ? 0.6 : 1 }}>
            {saving ? 'Sending…' : 'Send for approval'}
          </button>
        </div>
      </div>
    </div>
  );
}
