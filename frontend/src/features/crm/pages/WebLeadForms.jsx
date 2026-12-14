/**
 * WebLeadForms.jsx — Marketing → Journeys & Forms → Web-to-Lead Forms.
 *
 * The staff side of web-to-lead capture: mint a form key, paste the snippet
 * into the website, and watch what came in — including what was refused.
 *
 * What this page has to get right that a plain CRUD screen would not:
 *  - The form key is the credential. It is generated server-side, never chosen,
 *    and it is the only thing standing between a public URL and your lead table.
 *    It is shown for copying but hidden until revealed.
 *  - PATCH returns `form_key: '[redacted]'`. Merging that response into local
 *    state would blank the key, so every save re-reads the list (GET returns it).
 *  - Refused submissions matter more than accepted ones, so the refused count
 *    sits next to the captured one.
 *
 * Same page kit as the rest of Marketing (8 Dec 26): stat band, one table
 * (click a form for its key, snippet and submissions), shared dialogs.
 */
import { useState, useEffect, useCallback, useMemo } from 'react';
import { Globe, Plus, Copy, Check, RefreshCw, ShieldAlert, Pause, Play, Pencil, Inbox, CheckCircle, XCircle, Radio } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { RecordDialog, StatBand, Stat } from '@/components/pulse-ui';
import { MkShell, Action, MkTable, Badge, FormDialog, Field, fmtD } from '@/features/marketing/marketingShared';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:5000/api';
const fmtDateTime = (d) => {
  if (!d) return '—';
  const dt = new Date(d);
  return Number.isNaN(dt.getTime()) ? '—' : `${fmtD(d)} ${dt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
};

// The five values `web_lead_submissions.status` is constrained to. Everything
// except `accepted` is an enquiry that did NOT become a lead.
const STATUS_META = {
  accepted: { text: 'Accepted', tone: 'ok' }, duplicate: { text: 'Duplicate', tone: 'purple' },
  rejected: { text: 'Rejected', tone: 'bad' }, rate_limited: { text: 'Rate limited', tone: 'warn' }, spam: { text: 'Spam', tone: 'muted' },
};
const emptyForm = () => ({ name: '', lead_source: 'Website', default_zone: '', default_industry: '', max_per_hour: 60, allowed_origins: '', campaign_id: '' });
const captured = (f) => Math.max(0, (f.submissions_30d || 0) - (f.rejected_30d || 0));

function CopyBtn({ value, label = 'Copy' }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    // Clipboard is unavailable on an insecure origin — fall back to a prompt.
    try { await navigator.clipboard.writeText(value); } catch { window.prompt('Copy this:', value); }
    setDone(true); setTimeout(() => setDone(false), 1600);
  };
  return (
    <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={copy} title={label}>
      {done ? <Check size={12} /> : <Copy size={12} />} {done ? 'Copied' : label}
    </button>
  );
}

// Field names are the ones the public route reads; `website` is the honeypot
// and must stay present, hidden and empty.
const snippetFor = (key) => `<form action="${API_BASE}/public/web-lead/${key}" method="POST">
  <input name="company_name"    placeholder="Company" />
  <input name="contact_person"  placeholder="Your name" />
  <input name="email"           type="email" placeholder="Email" />
  <input name="phone"           placeholder="Phone" />
  <input name="industry"        placeholder="Industry" />
  <input name="location"        placeholder="City" />
  <textarea name="message"      placeholder="How can we help?"></textarea>

  <!-- Honeypot: keep it hidden and empty. Bots fill it; people never see it. -->
  <input name="website" tabindex="-1" autocomplete="off" style="display:none" />

  <button type="submit">Send enquiry</button>
</form>`;

/** One form's key, endpoint, snippet and submissions. */
function FormDetail({ f, onClose, onEdit, onToggle }) {
  const [keyShown, setKeyShown] = useState(false);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const endpoint = `${API_BASE}/public/web-lead/${f.form_key}`;

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { const { data } = await api.get(`/crm/web-lead-forms/${f.id}/submissions`); setRows(Array.isArray(data?.data) ? data.data : []); }
    catch (err) { setRows([]); setError(err.response?.data?.error || 'Could not load submissions'); }
    finally { setLoading(false); }
  }, [f.id]);
  useEffect(() => { load(); }, [load]);
  const counts = useMemo(() => rows.reduce((c, r) => ({ ...c, [r.status]: (c[r.status] || 0) + 1 }), {}), [rows]);
  const shown = filter === 'all' ? rows : rows.filter(r => r.status === filter);

  return (
    <RecordDialog title={f.name} width={880} badge={<Badge value={f.is_active ? 'active' : 'paused'} text={f.is_active ? 'Live' : 'Paused'} />}
      subtitle={`${f.lead_source}${f.default_zone ? ` · ${f.default_zone}` : ''}${f.default_industry ? ` · ${f.default_industry}` : ''} · max ${f.max_per_hour}/hr · ${(f.allowed_origins || []).length ? `${f.allowed_origins.length} allowed origin(s)` : 'any origin'}`}
      onClose={onClose}
      fields={[
        ['Captured (30 days)', String(captured(f))], ['Refused (30 days)', String(f.rejected_30d || 0)],
        ['Leads, all time', String(f.submission_count || 0)], ['Created', fmtD(f.created_at)],
        ['Last submission', f.last_submission_at ? fmtDateTime(f.last_submission_at) : 'None yet'],
      ]}
      actions={<>
        <button type="button" className="pulse-btn-secondary" onClick={() => onToggle(f)}>{f.is_active ? <><Pause size={13} /> Pause form</> : <><Play size={13} /> Make live</>}</button>
        <button type="button" className="pulse-btn-secondary" onClick={() => onEdit(f)}><Pencil size={13} /> Edit</button>
        <button type="button" className="pulse-btn-primary" onClick={onClose}>Close</button>
      </>}>
      <div className="mk-card">
        <div className="mk-card-head"><span>Form key</span>
          <span style={{ display: 'inline-flex', gap: 6 }}>
            <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={() => setKeyShown(s => !s)}>{keyShown ? 'Hide' : 'Reveal'}</button>
            <CopyBtn value={f.form_key} label="Copy key" />
          </span>
        </div>
        <div className="mk-card-body">
          <code>{keyShown ? f.form_key : '•'.repeat(Math.min(32, (f.form_key || '').length))}</code>
          <p className="mk-muted" style={{ margin: '8px 0 0', display: 'flex', gap: 6, alignItems: 'center' }}>
            <ShieldAlert size={12} /> Anyone holding this key can post enquiries to your pipeline. Paste it into your site, not into a public repo or a ticket.
          </p>
        </div>
      </div>
      <div className="mk-card">
        <div className="mk-card-head"><span>Endpoint &amp; website snippet</span>
          <span style={{ display: 'inline-flex', gap: 6 }}><CopyBtn value={endpoint} label="Copy URL" /><CopyBtn value={snippetFor(f.form_key)} label="Copy snippet" /></span>
        </div>
        <div className="mk-card-body">
          <code style={{ wordBreak: 'break-all' }}>{endpoint}</code>
          <details style={{ marginTop: 10 }}>
            <summary className="mk-link" style={{ display: 'inline' }}>Show the snippet to paste into your website</summary>
            <pre style={{ fontSize: 12, background: 'var(--color-bg-page, #f8f9fc)', padding: 12, borderRadius: 8, overflowX: 'auto', margin: '8px 0 0' }}>{snippetFor(f.form_key)}</pre>
          </details>
        </div>
      </div>
      <MkTable title={`Submissions · ${rows.length}`} loading={loading} error={error} rows={shown}
        empty={rows.length === 0 ? 'Nothing submitted through this form yet.' : 'Nothing with that status.'}
        headRight={<span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <select value={filter} onChange={e => setFilter(e.target.value)} aria-label="Submission status" style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--color-border, #e5e7eb)' }}>
            <option value="all">All ({rows.length})</option>
            {Object.entries(STATUS_META).filter(([k]) => counts[k]).map(([k, m]) => <option key={k} value={k}>{m.text} ({counts[k]})</option>)}
          </select>
          <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={load} title="Reload submissions"><RefreshCw size={12} /></button>
        </span>}
        cols={[
          { label: 'When', nowrap: true, get: s => fmtDateTime(s.created_at) },
          { label: 'Status', get: s => <Badge value={s.status} text={STATUS_META[s.status]?.text} tone={STATUS_META[s.status]?.tone || 'muted'} /> },
          { label: 'Company', get: s => s.company_name || '—' },
          { label: 'Email', get: s => s.email || '—' },
          // The reason is the whole point of logging a refusal.
          { label: 'Why refused', get: s => (s.reason ? <span className="mk-warn-text" style={{ fontWeight: 400 }}>{s.reason}</span> : '—') },
          { label: 'Lead', get: s => (s.lead_id ? `#${s.lead_id}` : '—') },
        ]} />
    </RecordDialog>
  );
}

export default function WebLeadForms({ embedded = false }) {
  const toast = useToast();
  const [forms, setForms] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [openF, setOpenF] = useState(null);
  const [editor, setEditor] = useState(null);        // null | {} (new) | form
  const [form, setForm] = useState(emptyForm());
  const [saving, setSaving] = useState(false);
  const [campaigns, setCampaigns] = useState([]);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { const { data } = await api.get('/crm/web-lead-forms'); setForms(Array.isArray(data) ? data : []); }
    catch (err) { setForms([]); setError(err.response?.data?.error || 'Could not load web-to-lead forms'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);
  // Keep an open form's detail in step with a re-read (key / status).
  useEffect(() => { setOpenF(o => (o ? forms.find(f => f.id === o.id) || null : o)); }, [forms]);

  const startEdit = (f) => {
    if (!campaigns.length) api.get('/marketing/campaigns').then(r => setCampaigns(Array.isArray(r.data) ? r.data : [])).catch(() => {});
    setForm(f ? {
      name: f.name || '', lead_source: f.lead_source || 'Website', default_zone: f.default_zone || '', default_industry: f.default_industry || '',
      max_per_hour: f.max_per_hour ?? 60, campaign_id: f.campaign_id || '', allowed_origins: (f.allowed_origins || []).join('\n'),
    } : emptyForm());
    setEditor(f || {});
  };
  const set = (k, v) => setForm(x => ({ ...x, [k]: v }));

  const save = async () => {
    if (!form.name.trim()) return toast.error('Give the form a name');
    const perHour = Number(form.max_per_hour);
    if (!Number.isFinite(perHour) || perHour <= 0) return toast.error('Submissions per hour must be a positive number');
    // One origin per line. Blank = accept from anywhere.
    const origins = form.allowed_origins.split('\n').map(o => o.trim()).filter(Boolean);
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(), lead_source: form.lead_source.trim() || 'Website',
        default_zone: form.default_zone.trim() || null, default_industry: form.default_industry.trim() || null,
        max_per_hour: perHour, allowed_origins: origins, campaign_id: form.campaign_id || null,
      };
      if (editor?.id) await api.patch(`/crm/web-lead-forms/${editor.id}`, payload);
      else await api.post('/crm/web-lead-forms', payload);
      setEditor(null);
      await load();   // re-read: the PATCH response redacts the key
      toast.success(editor?.id ? 'Form updated' : 'Form created — open it to copy its key');
    } catch (err) { toast.error(err.response?.data?.error || 'Could not save the form'); }
    finally { setSaving(false); }
  };
  const toggleActive = async (f) => {
    try {
      await api.patch(`/crm/web-lead-forms/${f.id}`, { is_active: !f.is_active });
      await load();
      toast.success(f.is_active ? 'Form paused — it now returns "not found"' : 'Form is live again');
    } catch (err) { toast.error(err.response?.data?.error || 'Could not change the form'); }
  };

  // submissions_30d includes refusals; captured is the difference, so the two
  // numbers partition the traffic instead of overlapping.
  const refused = forms.reduce((s, f) => s + (f.rejected_30d || 0), 0);

  return (
    <MkShell embedded={embedded} icon={Globe} title="Web-to-Lead Forms"
      subtitle="Turn a form on your website into an enquiry in CRM — with the refusals visible"
      actions={<>
        <Action icon={RefreshCw} onClick={load} disabled={loading} title="Refresh" iconOnly>Refresh</Action>
        <Action icon={Plus} primary onClick={() => startEdit(null)}>New Form</Action>
      </>}>
      {error && <div className="mk-error" role="alert">{error}</div>}

      <StatBand cols={4}>
        <Stat index={0} icon={Globe} label="Forms" value={forms.length} loading={loading} />
        <Stat index={1} icon={Radio} tone="success" label="Live" value={forms.filter(f => f.is_active).length} loading={loading} />
        <Stat index={2} icon={CheckCircle} tone="info" label="Captured (30 days)" value={forms.reduce((s, f) => s + captured(f), 0)} loading={loading} />
        <Stat index={3} icon={XCircle} tone={refused ? 'danger' : 'neutral'} label="Refused (30 days)" value={refused} loading={loading} />
      </StatBand>

      <MkTable loading={loading} rows={forms} onOpen={setOpenF} dim={f => !f.is_active}
        empty="No capture forms yet — create one to get a form key and a snippet for your website. Enquiries arrive in CRM, assigned by the usual round-robin."
        emptyActions={<button type="button" className="pulse-btn-primary" onClick={() => startEdit(null)}><Plus size={14} /> New Form</button>}
        cols={[
          { label: 'Form', strong: true, get: f => f.name },
          { label: 'Status', get: f => <Badge value={f.is_active ? 'active' : 'paused'} text={f.is_active ? 'Live' : 'Paused'} /> },
          { label: 'Lead source', get: f => f.lead_source || '—' },
          { label: 'Origins', get: f => ((f.allowed_origins || []).length ? `${f.allowed_origins.length} allowed` : 'Any') },
          { label: 'Captured 30d', num: true, get: f => captured(f) },
          { label: 'Refused 30d', num: true, get: f => (f.rejected_30d ? <span className="mk-warn-text">{f.rejected_30d}</span> : 0) },
          { label: 'Leads all time', num: true, get: f => f.submission_count || 0 },
          { label: 'Last submission', nowrap: true, get: f => (f.last_submission_at ? fmtDateTime(f.last_submission_at) : <span className="mk-muted"><Inbox size={12} /> none</span>) },
        ]} />

      {openF && <FormDetail f={openF} onClose={() => setOpenF(null)} onEdit={startEdit} onToggle={toggleActive} />}

      {editor && (
        <FormDialog title={editor.id ? 'Edit form' : 'New web-to-lead form'} width={560} onClose={() => setEditor(null)}
          onSave={save} saving={saving} saveLabel={editor.id ? 'Save changes' : 'Create form'}>
          <Field label="Form name" required full hint="Internal only. Names the source of the enquiry in your own reports.">
            <input value={form.name} onChange={e => set('name', e.target.value)} placeholder="Website — Contact Us" autoFocus />
          </Field>
          <Field label="Lead source"><input value={form.lead_source} onChange={e => set('lead_source', e.target.value)} placeholder="Website" /></Field>
          <Field label="Submissions per hour" hint="Counted from the table, so a restart cannot reset it.">
            <input type="number" min="1" max="10000" value={form.max_per_hour} onChange={e => set('max_per_hour', e.target.value)} />
          </Field>
          <Field label="Default zone" hint="Used only when the visitor leaves it blank."><input value={form.default_zone} onChange={e => set('default_zone', e.target.value)} placeholder="South" /></Field>
          <Field label="Default industry" hint="Used only when the visitor leaves it blank."><input value={form.default_industry} onChange={e => set('default_industry', e.target.value)} placeholder="Manufacturing" /></Field>
          <Field label="Campaign" full hint="Every enquiry this form captures is tagged with the campaign, so Marketing counts it.">
            <select value={form.campaign_id} onChange={e => set('campaign_id', e.target.value)}>
              <option value="">— None —</option>
              {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          <Field label="Allowed origins" full hint="One per line. Leave empty to accept from anywhere. A submission from any other origin is refused and logged.">
            <textarea rows={3} value={form.allowed_origins} onChange={e => set('allowed_origins', e.target.value)} placeholder={'https://yourcompany.com\nhttps://www.yourcompany.com'} />
          </Field>
        </FormDialog>
      )}
    </MkShell>
  );
}
