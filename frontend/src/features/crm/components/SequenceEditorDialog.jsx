/**
 * SequenceEditorDialog — create / edit an email nurture sequence.
 *
 * Sequences used to be editable in two CRM screens (CRM Email → Sequences and
 * Analysis & Automation → Pipeline Automation → Email Sequences) and RUN from a
 * third, Marketing → Journeys. Owner decision 3 Dec 26: author and run them in
 * one place — Marketing → Journeys — which now hosts this dialog. The data and
 * endpoints are unchanged (/crm/email-sequences, table email_sequences +
 * crm_email_sequence_steps).
 */
import { useEffect, useState } from 'react';
import api from '@/services/api/client';

const label = { fontSize: 12, fontWeight: 600, color: '#555', display: 'block', marginBottom: 5 };
const input = { width: '100%', padding: '8px 12px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 14, outline: 'none', boxSizing: 'border-box', background: '#fff' };
// Auto-enrol trigger (8 Dec 26): an enquiry created in, or moved to, this
// status is enrolled once — a database trigger on leads covers every path.
// '' = enrol by hand only. The old list held OPPORTUNITY stages, which never
// enrol anyone: only enquiries are enrolled.
const STAGES = ['New', 'Contacted', 'Qualified', 'Unqualified', 'Shelved', 'Converted'];

export default function SequenceEditorDialog({ sequence = null, onClose, onSaved }) {
  // A step is what the server stores: send day, subject, body. A template is a
  // shortcut that fills subject + body; it is not saved as a reference.
  const blankStep = (day = 0) => ({ delay_days: day, subject: '', body_html: '', template_id: '' });
  const [form, setForm] = useState(() => (sequence
    ? { name: sequence.name || '', trigger_stage: sequence.trigger_stage || '',
        steps: sequence.steps?.length
          ? sequence.steps.map(s => ({ delay_days: s.delay_days ?? 0, subject: s.subject || '', body_html: s.body_html || '', template_id: '' }))
          : [blankStep()] }
    : { name: '', trigger_stage: '', steps: [blankStep()] }));
  const [templates, setTemplates] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/crm/email-templates')
      .then(r => setTemplates(Array.isArray(r.data?.data) ? r.data.data : Array.isArray(r.data) ? r.data : []))
      .catch(() => setTemplates([]));
  }, []);

  const addStep = () => setForm(f => ({ ...f, steps: [...f.steps, blankStep(f.steps.length * 2)] }));
  const removeStep = idx => setForm(f => ({ ...f, steps: f.steps.filter((_, i) => i !== idx) }));
  const updateStep = (idx, k, v) => setForm(f => ({ ...f, steps: f.steps.map((s, i) => (i === idx ? { ...s, [k]: v } : s)) }));
  const useTemplate = (idx, id) => {
    const t = templates.find(x => String(x.id) === String(id));
    setForm(f => ({ ...f, steps: f.steps.map((s, i) => (i === idx
      ? { ...s, template_id: id, subject: t?.subject || s.subject, body_html: t?.body_html || s.body_html } : s)) }));
  };

  const save = async () => {
    setError('');
    if (!form.name.trim()) return setError('Sequence name is required');
    if (form.steps.some(s => !String(s.subject || '').trim() || !String(s.body_html || '').trim())) {
      return setError('Every step needs a subject and a message — type them or pick a template');
    }
    const body = { ...form, steps: form.steps.map((s, i) => ({ step_order: i + 1, delay_days: parseInt(s.delay_days, 10) || 0, subject: s.subject, body_html: s.body_html })) };
    setSaving(true);
    try {
      if (sequence?.id) await api.put(`/crm/email-sequences/${sequence.id}`, body);
      else await api.post('/crm/email-sequences', body);
      onSaved?.();
      onClose?.();
    } catch (e) {
      setError(e.response?.data?.error || e.response?.data?.message || 'Save failed');
    } finally { setSaving(false); }
  };

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }} onClick={onClose}>
      <div role="dialog" aria-modal="true" style={{ width: 520, background: '#fff', maxWidth: '100%', maxHeight: 'calc(100vh - 48px)', borderRadius: 12, overflow: 'auto', boxShadow: '0 20px 60px rgba(0,0,0,.18)' }} onClick={e => e.stopPropagation()}>
        <div style={{ padding: '20px 24px 14px', borderBottom: '1px solid #f0f0f4', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>{sequence ? 'Edit sequence' : 'New sequence'}</h3>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', fontSize: 22, cursor: 'pointer', color: '#888' }}>×</button>
        </div>
        <div style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          {error && <div style={{ background: 'var(--color-danger-bg, #fee2e2)', color: 'var(--color-danger, #b91c1c)', padding: '8px 10px', borderRadius: 8, fontSize: 13 }}>{error}</div>}
          <div>
            <label style={label}>Sequence name *</label>
            <input style={input} value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. New enquiry nurture" />
          </div>
          <div>
            <label style={label}>Enrol automatically when an enquiry is</label>
            <select style={input} value={form.trigger_stage} onChange={e => setForm(f => ({ ...f, trigger_stage: e.target.value }))}>
              <option value="">— Manual only (use Enrol) —</option>
              {STAGES.map(s => <option key={s} value={s}>{s}</option>)}
              {form.trigger_stage && !STAGES.includes(form.trigger_stage) && (
                <option value={form.trigger_stage}>{form.trigger_stage} (old value — enrols no one)</option>
              )}
            </select>
            <div style={{ fontSize: 11, color: '#888', marginTop: 4 }}>
              Only enquiries with an e-mail address are enrolled, once per sequence. Sending needs the company mail server set up.
            </div>
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
              <label style={{ ...label, marginBottom: 0 }}>Steps</label>
              <button type="button" className="pulse-btn-secondary" onClick={addStep}>+ Add step</button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {form.steps.map((step, idx) => (
                <div key={idx} style={{ background: '#f8f9fc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef0f4' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
                    <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--color-primary, #6B3FDB)' }}>Step {idx + 1}</span>
                    {form.steps.length > 1 && <button type="button" onClick={() => removeStep(idx)} style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>Remove</button>}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '110px 1fr', gap: 10 }}>
                    <div>
                      <label style={{ fontSize: 11, color: '#888', display: 'block', marginBottom: 4 }}>Send on day</label>
                      <input type="number" min={0} style={input} value={step.delay_days} onChange={e => updateStep(idx, 'delay_days', e.target.value)} />
                    </div>
                    <div>
                      <label style={{ fontSize: 11, color: '#888', display: 'block', marginBottom: 4 }}>Fill from template (optional)</label>
                      <select style={input} value={step.template_id} onChange={e => useTemplate(idx, e.target.value)}>
                        <option value="">— None —</option>
                        {templates.map(t => <option key={t.id} value={t.id}>{t.name || t.template_name}</option>)}
                      </select>
                    </div>
                  </div>
                  <div style={{ marginTop: 8 }}>
                    <label style={{ fontSize: 11, color: '#888', display: 'block', marginBottom: 4 }}>Subject *</label>
                    <input style={input} value={step.subject} onChange={e => updateStep(idx, 'subject', e.target.value)} />
                  </div>
                  <div style={{ marginTop: 8 }}>
                    <label style={{ fontSize: 11, color: '#888', display: 'block', marginBottom: 4 }}>Message *</label>
                    <textarea rows={4} style={{ ...input, fontFamily: 'inherit' }} value={step.body_html} onChange={e => updateStep(idx, 'body_html', e.target.value)} />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
        <div style={{ padding: '14px 24px', borderTop: '1px solid #f0f0f4', display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
          <button type="button" className="pulse-btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="pulse-btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save sequence'}</button>
        </div>
      </div>
    </div>
  );
}
