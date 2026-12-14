/**
 * OpportunityFormDialog — the ONE create/edit form for an opportunity.
 *
 * Board (OpportunitiesKanban), Table (Pursuits) and Tenders all open this, so a
 * deal is captured the same way whichever view you are in. Before 2026-12-03
 * the board had a five-field form with a free-text company and no enquiry link,
 * and the table had a richer form that sent neither an enquiry nor a customer —
 * the server refuses that ("an opportunity must belong to a customer"), so New
 * on the table could never save.
 *
 * Customer resolution mirrors POST /crm/opportunities: an enquiry carries its
 * company, otherwise pick an account. Won / Lost are not offered for an open
 * deal — closing goes through the board's close dialog (reason, competitor,
 * open-travel check); the server refuses it here anyway.
 *
 * A centred dialog, never a side drawer (owner rule).
 */
import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import api from '@/services/api/client';
import '../pages/Pursuits.css';

export const OPEN_STAGES = ['Prospecting', 'Qualification', 'Proposal', 'Negotiation'];
const CLOSED = ['won', 'lost', 'shelved'];

const blank = () => ({
  opportunity_name: '', lead_id: '', account_id: '', company_name: '', campaign_id: '',
  expected_value: '', estimate_value: '', probability_percentage: 50, stage: 'Prospecting',
  assigned_to: '', held_by: '', expected_closing_date: '', follow_up_date: '', notes: '',
});

const label = s => {
  const k = String(s ?? '').toLowerCase();
  return [...OPEN_STAGES, 'Won', 'Lost', 'Shelved'].find(x => x.toLowerCase() === k) || s || 'Prospecting';
};
const day = v => (v ? String(v).slice(0, 10) : '');
const empName = e => e.name || `${e.first_name || ''} ${e.last_name || ''}`.trim();
const arr = d => (Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : Array.isArray(d?.employees) ? d.employees : []);

/**
 * @param {object|null} record  null → create; an opportunity row → edit
 * @param {object} defaults     extra initial values for create (e.g. tender fields)
 */
/**
 * The Sales → Enablement playbook written for this stage (9 Dec 26 — playbooks
 * were never shown where the deal is worked).
 */
function StagePlaybook({ stage }) {
  const [books, setBooks] = useState([]);
  const key = String(stage || '').toLowerCase();
  useEffect(() => {
    if (!key || ['won', 'lost', 'shelved'].includes(key)) { setBooks([]); return undefined; }
    let live = true;
    api.get('/sales/playbooks', { params: { stage: key } })
      .then(r => { if (live) setBooks(Array.isArray(r.data?.data) ? r.data.data : []); })
      .catch(() => { if (live) setBooks([]); });
    return () => { live = false; };
  }, [key]);
  if (!books.length) return null;
  return (
    <div style={{ margin: '4px 0 12px', padding: '8px 12px', background: '#f5f3ff', border: '1px solid #e9e4ff', borderRadius: 8, fontSize: 12 }}>
      <strong style={{ color: '#5b21b6' }}>Playbook for this stage:</strong>{' '}
      {books.map((b, i) => (
        <span key={b.id}>{i > 0 ? ', ' : ''}
          <a href={`/PlaybookDetail?id=${b.id}`} target="_blank" rel="noopener noreferrer"
            onClick={() => { try { sessionStorage.setItem('selectedPlaybookId', b.id); } catch { /* ignore */ } }}
            style={{ color: '#6B3FDB', fontWeight: 600 }}>{b.name}</a>
          {b.step_count ? <span style={{ color: '#6b7280' }}> ({b.step_count} step{b.step_count === 1 ? '' : 's'})</span> : null}
        </span>
      ))}
    </div>
  );
}

export default function OpportunityFormDialog({ record = null, defaults = {}, onClose, onSaved, readOnly = false }) {
  const editing = !!record?.id;
  const [form, setForm] = useState(blank());
  const [leads, setLeads] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [campaigns, setCampaigns] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setForm(editing ? {
      ...blank(),
      opportunity_name: record.opportunity_name || '',
      lead_id: record.lead_id || '',
      account_id: record.account_id || '',
      campaign_id: record.campaign_id || '',
      expected_value: record.expected_value ?? '',
      estimate_value: record.estimate_value ?? '',
      probability_percentage: record.probability_percentage ?? 50,
      stage: label(record.stage),
      assigned_to: record.assigned_to || '',
      held_by: record.held_by || '',
      expected_closing_date: day(record.expected_closing_date),
      follow_up_date: day(record.follow_up_date),
      notes: record.notes || '',
    } : { ...blank(), ...defaults });
  }, [record]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    Promise.allSettled([
      api.get('/crm/leads'), api.get('/crm/accounts'), api.get('/employees'), api.get('/marketing/campaigns'),
    ]).then(([l, a, e, c]) => {
      if (l.status === 'fulfilled') setLeads(arr(l.value.data).filter(x => String(x.status || '').toLowerCase() !== 'converted' || String(x.id) === String(record?.lead_id)));
      if (a.status === 'fulfilled') setAccounts(arr(a.value.data?.accounts ?? a.value.data));
      if (e.status === 'fulfilled') setEmployees(arr(e.value.data));
      if (c.status === 'fulfilled') setCampaigns(arr(c.value.data));
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const closed = editing && CLOSED.includes(String(record.stage || '').toLowerCase());
  const stageOptions = closed ? [label(record.stage)] : OPEN_STAGES;

  // Picking an enquiry pre-fills what it already knows; the customer then comes
  // from the enquiry's company unless an account is chosen explicitly.
  const pickLead = id => {
    const l = leads.find(x => String(x.id) === String(id));
    setForm(f => ({
      ...f, lead_id: id,
      opportunity_name: f.opportunity_name || (l ? `${l.company_name || ''}${l.requirement ? ` — ${l.requirement}` : ''}`.trim() : ''),
      expected_value: f.expected_value === '' && l?.lead_value ? l.lead_value : f.expected_value,
      campaign_id: f.campaign_id || l?.campaign_id || '',
    }));
  };

  const submit = async e => {
    e.preventDefault();
    setError('');
    if (!form.opportunity_name.trim()) return setError('Opportunity name is required');
    if (!editing && !form.lead_id && !form.account_id && !form.company_name.trim()) {
      return setError('Pick the enquiry it came from, or the customer account');
    }
    const body = { ...form };
    if (!body.account_id) delete body.account_id;
    if (!body.company_name) delete body.company_name;
    if (closed) delete body.stage;
    setSaving(true);
    try {
      const res = editing
        ? await api.put(`/crm/opportunities/${record.id}`, body)
        : await api.post('/crm/opportunities', body);
      onSaved?.(res.data);
      onClose?.();
    } catch (err) {
      setError(err.response?.data?.error || err.response?.data?.errors?.join?.('; ') || 'Save failed');
    } finally { setSaving(false); }
  };

  return (
    <div className="pu-overlay" onClick={onClose}>
      <div className="pu-modal pu-modal-lg" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="pu-modal-hd">
          <h3>{editing ? `Edit ${record.opportunity_number || 'opportunity'}` : 'New opportunity'}</h3>
          <button type="button" className="pu-icon-btn" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        <form className="pu-modal-body" onSubmit={e => { if (readOnly) { e.preventDefault(); return; } submit(e); }}>
          <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
          {error && <div className="pu-form-error" style={{ color: 'var(--color-danger)', marginBottom: 10 }}>{error}</div>}
          <div className="pu-field">
            <label>Opportunity name *</label>
            <input value={form.opportunity_name} onChange={e => set('opportunity_name', e.target.value)} placeholder="Deal / project name…" />
          </div>
          <div className="pu-row2">
            <div className="pu-field"><label>Enquiry (IEM)</label>
              <select value={form.lead_id} onChange={e => pickLead(e.target.value)}>
                <option value="">— None —</option>
                {leads.map(l => <option key={l.id} value={l.id}>{[l.iem_no, l.company_name].filter(Boolean).join(' · ')}</option>)}
              </select></div>
            <div className="pu-field"><label>Customer account{!form.lead_id && !editing ? ' *' : ''}</label>
              <select value={form.account_id} onChange={e => set('account_id', e.target.value)}>
                <option value="">{form.lead_id ? '— From the enquiry —' : '— Select —'}</option>
                {accounts.map(a => <option key={a.id} value={a.id}>{a.name || a.account_name}</option>)}
              </select></div>
          </div>
          <div className="pu-row2">
            <div className="pu-field"><label>Value (₹)</label>
              <input type="number" min="0" value={form.expected_value} onChange={e => set('expected_value', e.target.value)} placeholder="0" /></div>
            <div className="pu-field"><label>Estimate (₹)</label>
              <input type="number" min="0" value={form.estimate_value} onChange={e => set('estimate_value', e.target.value)} placeholder="0" /></div>
          </div>
          <div className="pu-row2">
            <div className="pu-field"><label>Probability %</label>
              <input type="number" min="0" max="100" value={form.probability_percentage} onChange={e => set('probability_percentage', e.target.value)} /></div>
            <div className="pu-field"><label>Stage</label>
              <select value={form.stage} onChange={e => set('stage', e.target.value)} disabled={closed}>
                {stageOptions.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
              {!closed && <small style={{ color: 'var(--color-text-muted, #6b7280)' }}>Close a deal as Won / Lost from the board.</small>}</div>
          </div>
          <StagePlaybook stage={form.stage} />
          <div className="pu-row2">
            <div className="pu-field"><label>Owner</label>
              <select value={form.assigned_to} onChange={e => set('assigned_to', e.target.value)}>
                <option value="">— Select —</option>
                {employees.map(e => <option key={e.id} value={e.id}>{empName(e)}</option>)}
              </select></div>
            <div className="pu-field"><label>Held by</label>
              <select value={form.held_by} onChange={e => set('held_by', e.target.value)}>
                <option value="">— Select —</option>
                {employees.map(e => <option key={e.id} value={e.id}>{empName(e)}</option>)}
              </select></div>
          </div>
          <div className="pu-row2">
            <div className="pu-field"><label>Follow-up date</label>
              <input type="date" value={form.follow_up_date} onChange={e => set('follow_up_date', e.target.value)} /></div>
            <div className="pu-field"><label>Expected close</label>
              <input type="date" value={form.expected_closing_date} onChange={e => set('expected_closing_date', e.target.value)} /></div>
          </div>
          <div className="pu-field"><label>Campaign</label>
            <select value={form.campaign_id} onChange={e => set('campaign_id', e.target.value)}>
              <option value="">— None —</option>
              {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></div>
          <div className="pu-field"><label>Notes</label>
            <textarea rows={3} value={form.notes} onChange={e => set('notes', e.target.value)} /></div>
          </fieldset>
          <div className="pu-modal-ft">
            <button type="button" className="pu-btn-outline" onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</button>
            {!readOnly && <button type="submit" className="pu-btn-primary" disabled={saving}>{saving ? 'Saving…' : editing ? 'Save' : 'Create'}</button>}
          </div>
        </form>
      </div>
    </div>
  );
}
