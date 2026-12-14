import { useEffect, useState } from 'react';
import { X, MapPin } from 'lucide-react';
import api from '@/services/api/client';
import VocabSelect from '@/components/core/VocabSelect';
import { projectStageOf, lifecycleErrorMessage } from '../shared/projectStage';

/**
 * The ONE New / Edit Project form (14 Dec 26).
 *
 * Projects → Projects and Delivery Boards → Project Master each had their own
 * form with different fields (one typed the customer, one had no site, neither
 * had both). Both pages, and Project Detail's Edit, now open this dialog.
 * The customer is picked from the customer list (accounts); the server stores
 * the account and copies its name.
 */
export const ZONES = ['North', 'South', 'East', 'West', 'Central'];
export const BILLING_TYPES = [
  { v: 'fixed', l: 'Fixed' },
  { v: 'time_and_material', l: 'Time & Material' },
  { v: 'milestone', l: 'Milestone' },
  { v: 'unit_rate', l: 'Unit Rate' },
  { v: 'cost_plus', l: 'Cost Plus' },
];
export const PROJECT_STATUSES = ['planning', 'active', 'on_hold', 'completed', 'cancelled'];

const cap = (s) => (s ? s.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : '');
const list = (d, ...keys) => {
  if (Array.isArray(d)) return d;
  for (const k of keys) if (Array.isArray(d?.[k])) return d[k];
  return [];
};
const d10 = (v) => (v ? String(v).slice(0, 10) : '');

const emptyForm = () => ({
  project_code: '', project_name: '', description: '',
  account_id: '', customer_name: '', opportunity_id: '',
  project_type: 'EPC', product_line_id: '', billing_type: '',
  status: 'planning', start_date: new Date().toISOString().slice(0, 10), end_date: '',
  target_date: '', forecast_date: '', budget_amount: '', project_manager_id: '',
  zone: '', site_state: '', site_city: '', site_address: '', latitude: '', longitude: '',
});

const lbl = { display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--color-text-secondary)', marginBottom: 5 };
const inp = {
  width: '100%', boxSizing: 'border-box', padding: '8px 10px', fontSize: 13,
  border: '1px solid var(--color-border)', borderRadius: 7, background: 'var(--color-background)',
  color: 'var(--color-text-primary)', fontFamily: 'inherit',
};
const row2 = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 };
const section = { fontSize: 11, fontWeight: 700, letterSpacing: '.04em', textTransform: 'uppercase', color: 'var(--color-text-secondary)', marginTop: 6 };

export default function ProjectFormDialog({ open, projectId = null, stageSource = null, onClose, onSaved }) {
  const [form, setForm] = useState(emptyForm());
  const [refs, setRefs] = useState({ employees: [], accounts: [], opportunities: [], productLines: [] });
  const [stageRow, setStageRow] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [geoMsg, setGeoMsg] = useState('');
  const [geocoding, setGeocoding] = useState(false);

  // Reference lists — each degrades to empty on 403.
  useEffect(() => {
    if (!open) return;
    const get = (u, ...k) => api.get(u).then(r => list(r.data, ...k)).catch(() => []);
    Promise.all([
      get('/projects/employees'),
      get('/crm/accounts', 'accounts', 'data'),
      get('/crm/opportunities', 'opportunities', 'data'),
      get('/projects/product-lines'),
    ]).then(([employees, accounts, opportunities, productLines]) =>
      setRefs({ employees, accounts, opportunities, productLines }));
  }, [open]);

  // Load the form: blank + next code + default billing type, or the project.
  useEffect(() => {
    if (!open) return;
    setError(''); setGeoMsg('');
    if (!projectId) {
      const f = emptyForm();
      setStageRow(null);
      Promise.all([
        api.get('/projects/projects/next-code').then(r => r.data?.code || '').catch(() => ''),
        api.get('/projects/settings').then(r => r.data?.default_billing_type || 'fixed').catch(() => 'fixed'),
      ]).then(([code, billing]) => setForm({ ...f, project_code: code, billing_type: billing }));
      return;
    }
    setStageRow(stageSource);
    api.get(`/projects/projects/${projectId}`).then(({ data: p }) => {
      setStageRow(st => ({ ...(st || {}), ...p }));
      setForm({
        ...emptyForm(),
        project_code: p.project_code || '', project_name: p.project_name || '', description: p.description || '',
        account_id: p.account_id ?? '', customer_name: p.customer_name || p.client_name || '',
        opportunity_id: p.opportunity_id ?? '', project_type: p.project_type || 'EPC',
        product_line_id: p.product_line_id ?? '', billing_type: p.billing_type || 'fixed',
        status: p.status || 'planning', start_date: d10(p.start_date), end_date: d10(p.end_date),
        target_date: d10(p.target_date), forecast_date: d10(p.forecast_date),
        budget_amount: p.budget_amount ?? '', project_manager_id: p.project_manager_id ?? '',
        zone: p.zone || '', site_state: p.site_state || '', site_city: p.site_city || '',
        site_address: p.site_address || '', latitude: p.latitude ?? '', longitude: p.longitude ?? '',
      });
    }).catch(() => setError('Could not load the project.'));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectId]);

  if (!open) return null;

  const setF = (k, v) => { setForm(f => ({ ...f, [k]: v })); if (error) setError(''); };

  // Picking an opportunity fills the customer from it when none is chosen yet.
  const pickOpportunity = (id) => {
    const o = refs.opportunities.find(x => String(x.id) === String(id));
    setForm(f => ({
      ...f, opportunity_id: id,
      account_id: f.account_id || (o?.account_id ?? ''),
    }));
  };

  const geocode = async () => {
    const q = [form.site_address, form.site_city, form.site_state].filter(Boolean).join(', ');
    if (!q.trim()) { setGeoMsg('Enter a site address, city or state first.'); return; }
    setGeocoding(true); setGeoMsg('');
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&addressdetails=1&limit=1&accept-language=en`);
      const data = await res.json();
      if (Array.isArray(data) && data.length) {
        const a = data[0].address || {};
        setForm(f => ({
          ...f,
          latitude: parseFloat(data[0].lat).toFixed(7),
          longitude: parseFloat(data[0].lon).toFixed(7),
          site_state: f.site_state || a.state || '',
          site_city: f.site_city || a.city || a.town || a.village || a.county || '',
        }));
        setGeoMsg('Coordinates found — review and adjust if needed.');
      } else setGeoMsg('No match found. Enter latitude/longitude manually.');
    } catch { setGeoMsg('Lookup failed. Enter latitude/longitude manually.'); }
    finally { setGeocoding(false); }
  };

  const save = async () => {
    if (!form.project_name.trim()) { setError('Project name is required.'); return; }
    const nn = (v) => (v === '' || v === undefined ? null : v);
    const payload = {
      project_name: form.project_name.trim(),
      description: nn(form.description),
      account_id: nn(form.account_id),
      opportunity_id: nn(form.opportunity_id),
      project_type: nn(form.project_type),
      product_line_id: nn(form.product_line_id),
      billing_type: nn(form.billing_type),
      status: form.status || 'planning',
      start_date: nn(form.start_date), end_date: nn(form.end_date),
      target_date: nn(form.target_date), forecast_date: nn(form.forecast_date),
      budget_amount: nn(form.budget_amount),
      // The projects validation rule targets `budget`; mirror the value.
      budget: Number(form.budget_amount) || 0,
      project_manager_id: nn(form.project_manager_id),
      zone: nn(form.zone), site_state: nn(form.site_state), site_city: nn(form.site_city),
      site_address: nn(form.site_address), latitude: nn(form.latitude), longitude: nn(form.longitude),
    };
    // A project with no customer picked keeps the name it had (older projects).
    if (!payload.account_id && !projectId) payload.customer_name = null;
    if (!projectId) payload.project_code = form.project_code;
    setSaving(true);
    try {
      const res = projectId
        ? await api.put(`/projects/projects/${projectId}`, payload)
        : await api.post('/projects/projects', payload);
      onSaved?.(res.data, projectId ? 'updated' : 'created');
      onClose?.();
    } catch (err) {
      const d = err?.response?.data;
      setError(Array.isArray(d?.errors) && d.errors.length
        ? d.errors.map(e => e.message || String(e)).join(' ')
        : lifecycleErrorMessage(err, projectId ? 'edit this project' : 'create projects'));
    } finally { setSaving(false); }
  };

  const accountName = (a) => a.account_name || a.name || `Customer ${a.id}`;

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <div role="dialog" aria-modal="true" aria-label={projectId ? 'Edit project' : 'New project'} onClick={e => e.stopPropagation()}
        style={{ width: 640, maxWidth: '100%', maxHeight: 'calc(100vh - 48px)', overflowY: 'auto', background: 'var(--color-background-primary, #fff)', borderRadius: 12, boxShadow: '0 20px 60px rgba(0,0,0,.18)', padding: 24, animation: 'pulse-dialog-in .18s ease-out' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
          <h3 style={{ margin: 0, fontSize: 17, color: 'var(--color-text-primary)' }}>{projectId ? 'Edit Project' : 'New Project'}</h3>
          <button aria-label="Close" onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)' }}><X size={20} /></button>
        </div>

        {error && <div role="alert" style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, padding: '10px 14px', marginBottom: 14, color: '#b91c1c', fontSize: 12.5 }}>{error}</div>}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={section}>Project</div>
          <div style={row2}>
            <div><label style={lbl}>Project Code</label>
              <input value={form.project_code} readOnly style={{ ...inp, background: 'var(--color-background-secondary)', color: 'var(--color-text-secondary)' }} /></div>
            <div><label style={lbl}>Status</label>
              <select value={form.status} onChange={e => setF('status', e.target.value)} style={inp}>
                {PROJECT_STATUSES.map(s => <option key={s} value={s}>{cap(s)}</option>)}
              </select></div>
          </div>
          <div><label style={lbl}>Project Name *</label>
            <input value={form.project_name} onChange={e => setF('project_name', e.target.value)} placeholder="Project name…" style={inp} /></div>
          <div><label style={lbl}>Description (product code)</label>
            <input value={form.description} onChange={e => setF('description', e.target.value)} placeholder="e.g. ASTRA-60A-415V" style={inp} /></div>

          <div style={section}>Customer</div>
          <div style={row2}>
            <div><label style={lbl}>Customer</label>
              <select value={form.account_id} onChange={e => setF('account_id', e.target.value)} style={inp} aria-label="Customer">
                <option value="">{form.customer_name && !form.account_id ? `${form.customer_name} (not linked)` : '— Select customer —'}</option>
                {refs.accounts.map(a => <option key={a.id} value={a.id}>{accountName(a)}</option>)}
              </select></div>
            <div><label style={lbl}>Opportunity (IPM)</label>
              <select value={form.opportunity_id} onChange={e => pickOpportunity(e.target.value)} style={inp}>
                <option value="">— None —</option>
                {refs.opportunities.map(o => (
                  <option key={o.id} value={o.id}>{o.opportunity_number ? `${o.opportunity_number} — ` : ''}{o.opportunity_name || o.name || `Opportunity ${o.id}`}</option>
                ))}
              </select></div>
          </div>

          <div style={section}>Scope & money</div>
          <div style={row2}>
            <div><label style={lbl}>Project Type</label>
              <VocabSelect vocab="project-types" value={form.project_type} onChange={v => setF('project_type', v)} selectStyle={inp} /></div>
            <div><label style={lbl}>Product Type</label>
              <select value={form.product_line_id} onChange={e => setF('product_line_id', e.target.value)} style={inp}>
                <option value="">— Select —</option>
                {refs.productLines.map(pl => <option key={pl.id} value={pl.id}>{pl.display_name || pl.name}</option>)}
              </select></div>
          </div>
          <div style={row2}>
            <div><label style={lbl}>Contract Value (₹)</label>
              <input type="number" min="0" value={form.budget_amount} onChange={e => setF('budget_amount', e.target.value)} placeholder="0" style={inp} /></div>
            <div><label style={lbl}>Billing Type</label>
              <select value={form.billing_type} onChange={e => setF('billing_type', e.target.value)} style={inp}>
                {BILLING_TYPES.map(b => <option key={b.v} value={b.v}>{b.l}</option>)}
              </select></div>
          </div>
          <div style={row2}>
            <div><label style={lbl}>Project Manager</label>
              <select value={form.project_manager_id} onChange={e => setF('project_manager_id', e.target.value)} style={inp}>
                <option value="">— Select —</option>
                {refs.employees.map(emp => <option key={emp.id} value={emp.id}>{`${emp.first_name || ''} ${emp.last_name || ''}`.trim() || emp.name || `#${emp.id}`}</option>)}
              </select></div>
            <div><span style={lbl}>Stage</span>
              <div data-testid="stage-readonly" title="Set by the project's lifecycle; change it by advancing the lifecycle" style={{ ...inp, color: 'var(--color-text-secondary)' }}>
                {projectId ? projectStageOf(stageRow).label : 'Set by the lifecycle (starts at Handover)'}
              </div></div>
          </div>

          <div style={section}>Dates</div>
          <div style={row2}>
            <div><label style={lbl}>Start Date</label><input type="date" value={form.start_date} onChange={e => setF('start_date', e.target.value)} style={inp} /></div>
            <div><label style={lbl}>End Date</label><input type="date" value={form.end_date} onChange={e => setF('end_date', e.target.value)} style={inp} /></div>
          </div>
          <div style={row2}>
            <div><label style={lbl}>Target Date</label><input type="date" value={form.target_date} onChange={e => setF('target_date', e.target.value)} style={inp} /></div>
            <div><label style={lbl}>Forecast Date</label><input type="date" value={form.forecast_date} onChange={e => setF('forecast_date', e.target.value)} style={inp} /></div>
          </div>

          <div style={section}>Site</div>
          <div style={row2}>
            <div><label style={lbl}>Zone</label>
              <select value={form.zone} onChange={e => setF('zone', e.target.value)} style={inp}>
                <option value="">— Select —</option>
                {[...new Set([...ZONES, form.zone].filter(Boolean))].map(z => <option key={z} value={z}>{z}</option>)}
              </select></div>
            <div><label style={lbl}>State</label>
              <input value={form.site_state} onChange={e => setF('site_state', e.target.value)} placeholder="e.g. Tamil Nadu" style={inp} /></div>
          </div>
          <div style={row2}>
            <div><label style={lbl}>City</label><input value={form.site_city} onChange={e => setF('site_city', e.target.value)} placeholder="e.g. Chennai" style={inp} /></div>
            <div><label style={lbl}>Site Address</label><input value={form.site_address} onChange={e => setF('site_address', e.target.value)} placeholder="Installation site address…" style={inp} /></div>
          </div>
          <div style={{ ...row2, alignItems: 'end' }}>
            <div style={row2}>
              <div><label style={lbl}>Latitude</label><input type="number" step="0.0000001" value={form.latitude} onChange={e => setF('latitude', e.target.value)} style={inp} /></div>
              <div><label style={lbl}>Longitude</label><input type="number" step="0.0000001" value={form.longitude} onChange={e => setF('longitude', e.target.value)} style={inp} /></div>
            </div>
            <button type="button" onClick={geocode} disabled={geocoding} className="pulse-btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, justifyContent: 'center' }}>
              <MapPin size={14} /> {geocoding ? 'Finding…' : 'Find coordinates'}
            </button>
          </div>
          {geoMsg && <div style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>{geoMsg}</div>}
        </div>

        <div style={{ display: 'flex', gap: 10, marginTop: 20, justifyContent: 'flex-end' }}>
          <button onClick={onClose} className="pulse-btn-secondary">Cancel</button>
          <button onClick={save} disabled={saving} className="pulse-btn-primary">{saving ? 'Saving…' : (projectId ? 'Save Changes' : 'Create Project')}</button>
        </div>
      </div>
    </div>
  );
}
