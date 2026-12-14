/**
 * CRM → CRM Email (rebuilt 8 Dec 26).
 *
 * What it is for: writing to a customer FROM the enquiry, deal or contact, so
 * the e-mail is filed on that record and everyone on the deal can see what was
 * said. It is not a second mail client.
 *
 * It sends through the company mail server set once in Platform &
 * Integrations → SMTP (the same one notifications and Marketing Journeys use).
 * Nobody connects a personal mailbox any more: that screen asked each person
 * for their SMTP password, its "Sync" never fetched mail, and "Send" with no
 * mailbox saved an unsent e-mail and closed as if it had gone. Replies come
 * back to the sender's own inbox (Reply-To); "Log received e-mail" files one
 * on the record.
 *
 * Folders: Sent · Received · Drafts · Scheduled · Failed, plus Templates and
 * Analytics. "Schedule" now really sends at the chosen time.
 */
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import DOMPurify from 'dompurify';
import { Mail, Plus, Inbox, RefreshCw, FileText } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import useOpenRecord from '@/hooks/useOpenRecord';
import {
  CrmShell, Action, Filters, Spacer, Badge, MkTable, FormDialog, Field, useCrmAccess,
  toLocalInput, fromLocalInput, fmtDT, errText, Pager, label,
} from '../crmShared';

const FOLDERS = [
  { id: 'review', label: 'To review', countKey: 'review' },   // shared-mailbox mail from new senders (8 Dec 26)
  { id: 'sent', label: 'Sent' }, { id: 'received', label: 'Received', countKey: 'received' },
  { id: 'drafts', label: 'Drafts', countKey: 'draft' }, { id: 'scheduled', label: 'Scheduled', countKey: 'scheduled' },
  { id: 'failed', label: 'Failed', countKey: 'failed' },
  { id: 'templates', label: 'Templates' }, { id: 'analytics', label: 'Analytics' },
];
const TONE = { sent: 'ok', received: 'info', draft: 'muted', scheduled: 'purple', failed: 'bad' };
const CATEGORIES = ['prospect', 'follow_up', 'proposal', 'closing', 'general'];
const PER = 50;
const arr = d => (Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : Array.isArray(d?.accounts) ? d.accounts : Array.isArray(d?.contacts) ? d.contacts : []);
const toList = v => (Array.isArray(v) ? v : String(v || '').split(/[,;]/)).map(s => s.trim()).filter(Boolean);
const textToHtml = t => (/<[a-z][\s\S]*>/i.test(t) ? t : String(t || '').split(/\n/).map(l => l.replace(/&/g, '&amp;').replace(/</g, '&lt;')).join('<br>'));
const htmlToText = h => String(h || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').trim();

const blankMail = (pre = {}) => ({ to: '', cc: '', subject: '', body: '', lead_id: '', opportunity_id: '', contact_id: '', account_id: '', template_id: '', when: 'now', scheduled_at: '', ...pre });

export default function CRMEmail({ embedded }) {
  const toast = useToast();
  const { readOnly, canAdd, canEdit, canDelete } = useCrmAccess();
  const [sp] = useSearchParams();
  const [folder, setFolder] = useState(sp.get('folder') || 'sent');
  const [f, setF] = useState({ search: '', from: '', to: '', account_id: '' });
  const [page, setPage] = useState(1);
  const [res, setRes] = useState({ data: [], total: 0, counts: {}, company_mail: { configured: true } });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [opts, setOpts] = useState({ leads: [], opps: [], contacts: [], accounts: [] });
  const [templates, setTemplates] = useState([]);
  const [analytics, setAnalytics] = useState(null);
  const [compose, setCompose] = useState(null);      // { form, id? }
  const [viewing, setViewing] = useState(null);
  const [logging, setLogging] = useState(null);
  const [tplEdit, setTplEdit] = useState(null);
  const [busy, setBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [recipients, setRecipients] = useState([]);
  const [recSearch, setRecSearch] = useState('');
  const [filing, setFiling] = useState(null);   // { lead_id, opportunity_id, contact_id, account_id } while filing a To-review e-mail

  const isMailFolder = !['templates', 'analytics'].includes(folder);
  const set = (k, v) => { setF(p => ({ ...p, [k]: v })); setPage(1); };

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const r = await api.get('/crm/emails', { params: { folder: isMailFolder ? folder : 'all', page, per_page: PER, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)) } });
      setRes({ data: r.data?.data || [], total: r.data?.total || 0, counts: r.data?.counts || {}, company_mail: r.data?.company_mail || { configured: false } });
    } catch (e) { setError(errText(e, 'Could not load e-mails')); }
    finally { setLoading(false); }
  }, [folder, page, f, isMailFolder]);
  useEffect(() => { load(); }, [load]);

  const loadTemplates = useCallback(() => api.get('/crm/email-templates').then(r => setTemplates(arr(r.data))).catch(() => setTemplates([])), []);
  useEffect(() => { loadTemplates(); }, [loadTemplates]);
  useEffect(() => { if (folder === 'analytics') api.get('/crm/email-analytics').then(r => setAnalytics(r.data?.data || null)).catch(() => setAnalytics(null)); }, [folder]);
  useEffect(() => {
    Promise.allSettled([api.get('/crm/leads'), api.get('/crm/opportunities'), api.get('/crm/contacts'), api.get('/crm/accounts')])
      .then(([l, o, c, a]) => setOpts({
        leads: l.status === 'fulfilled' ? arr(l.value.data) : [], opps: o.status === 'fulfilled' ? arr(o.value.data) : [],
        contacts: c.status === 'fulfilled' ? arr(c.value.data) : [], accounts: a.status === 'fulfilled' ? arr(a.value.data) : [],
      }));
  }, []);
  useEffect(() => {
    if (!compose) return;
    const t = setTimeout(() => api.get('/crm/emails/recipients', { params: { search: recSearch } }).then(r => setRecipients(arr(r.data))).catch(() => {}), 250);
    return () => clearTimeout(t);
  }, [recSearch, compose]);

  // Deep link from a record: /CRMEmail?compose=1&lead_id=3&to=a@b.com
  useEffect(() => {
    if (sp.get('compose') && canAdd) {
      setCompose({ form: blankMail({ to: sp.get('to') || '', lead_id: sp.get('lead_id') || '', opportunity_id: sp.get('opportunity_id') || '', contact_id: sp.get('contact_id') || '', account_id: sp.get('account_id') || '' }) });
    }
  }, [sp, canAdd]);

  const openRow = useCallback((e) => {
    if (['draft', 'scheduled', 'failed'].includes(e.status) && canEdit) {
      setCompose({ id: e.id, row: e, form: blankMail({
        to: toList(e.to_emails).join(', '), cc: toList(e.cc_emails).join(', '), subject: e.subject || '', body: htmlToText(e.body_html),
        lead_id: e.lead_id || '', opportunity_id: e.opportunity_id || '', contact_id: e.contact_id || '', account_id: e.crm_account_id || '',
        when: e.status === 'scheduled' ? 'later' : 'now', scheduled_at: toLocalInput(e.scheduled_at),
      }) });
    } else setViewing(e);
  }, [canEdit]);
  useOpenRecord(res.data, openRow);

  const pickRecipient = (r) => {
    setCompose(c => ({ ...c, form: { ...c.form,
      to: r.email ? [...new Set([...toList(c.form.to), r.email])].join(', ') : c.form.to,
      lead_id: r.kind === 'lead' ? r.id : (r.kind === 'opportunity' ? (r.lead_id || c.form.lead_id) : c.form.lead_id),
      opportunity_id: r.kind === 'opportunity' ? r.id : c.form.opportunity_id,
      contact_id: r.kind === 'contact' ? r.id : c.form.contact_id,
      account_id: r.account_id || c.form.account_id,
    } }));
    if (!r.email) toast.info('No e-mail address on that record — type it in To');
  };
  const applyTemplate = (id) => {
    const t = templates.find(x => String(x.id) === String(id));
    setCompose(c => ({ ...c, form: { ...c.form, template_id: id, subject: t ? t.subject : c.form.subject, body: t ? htmlToText(t.body_html) : c.form.body } }));
  };

  const send = async (action) => {
    const fm = compose.form;
    setBusy(true);
    try {
      const body = {
        id: compose.id, action, to_emails: toList(fm.to), cc_emails: toList(fm.cc), subject: fm.subject, body_html: textToHtml(fm.body),
        lead_id: fm.lead_id || null, opportunity_id: fm.opportunity_id || null, contact_id: fm.contact_id || null, account_id: fm.account_id || null,
        scheduled_at: action === 'schedule' ? fromLocalInput(fm.scheduled_at) : undefined,
      };
      const r = await api.post('/crm/emails', body);
      const row = r.data?.data;
      if (action === 'send' && row?.status !== 'sent') {
        toast.error(`Not sent — ${row?.send_error || 'the mail server refused it'}. It is kept under Failed.`);
        setFolder('failed');
      } else {
        toast.success(action === 'send' ? 'E-mail sent and filed on the record' : action === 'schedule' ? `Scheduled for ${fmtDT(row?.scheduled_at)}` : 'Draft saved');
        setFolder(action === 'send' ? 'sent' : action === 'schedule' ? 'scheduled' : 'drafts');
      }
      setCompose(null); setPage(1); load();
    } catch (e) { toast.error(errText(e, 'Could not save the e-mail')); }
    finally { setBusy(false); }
  };
  const resend = async (e) => {
    setBusy(true);
    try {
      const r = await api.post(`/crm/emails/${e.id}/send`);
      if (r.data?.data?.status === 'sent') toast.success('Sent'); else toast.error(`Still not sent — ${r.data?.send_error || 'refused'}`);
      setViewing(null); setCompose(null); load();
    } catch (err) { toast.error(errText(err, 'Could not send')); }
    finally { setBusy(false); }
  };
  const cancelSchedule = async (e) => {
    try { await api.post(`/crm/emails/${e.id}/cancel-schedule`); toast.success('Moved back to Drafts'); setCompose(null); load(); }
    catch (err) { toast.error(errText(err, 'Could not cancel')); }
  };
  const remove = async () => {
    const id = pendingDelete; setPendingDelete(null);
    try { await api.delete(`/crm/emails/${id}`); toast.success('Deleted'); setCompose(null); load(); }
    catch (err) { toast.error(errText(err, 'Could not delete')); }
  };
  const fileIt = async () => {
    setBusy(true);
    try {
      await api.post(`/crm/emails/${viewing.id}/file`, { lead_id: filing.lead_id || null, opportunity_id: filing.opportunity_id || null, contact_id: filing.contact_id || null, account_id: filing.account_id || null });
      toast.success('Filed on the record'); setViewing(null); setFiling(null); load();
    } catch (e) { toast.error(errText(e, 'Could not file it')); }
    finally { setBusy(false); }
  };
  const makeEnquiry = async () => {
    setBusy(true);
    try {
      const r = await api.post(`/crm/emails/${viewing.id}/create-enquiry`);
      toast.success(`Enquiry ${r.data?.data?.lead?.iem_no || ''} created`); setViewing(null); setFiling(null); load();
    } catch (e) { toast.error(errText(e, 'Could not create the enquiry')); }
    finally { setBusy(false); }
  };
  const ignoreIt = async () => {
    setBusy(true);
    try { await api.post(`/crm/emails/${viewing.id}/ignore`); toast.success('Ignored'); setViewing(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not update')); }
    finally { setBusy(false); }
  };
  const saveLog = async () => {
    const fm = logging;
    setBusy(true);
    try {
      await api.post('/crm/emails/log-received', { ...fm, body_html: textToHtml(fm.body), received_at: fromLocalInput(fm.received_at),
        lead_id: fm.lead_id || null, opportunity_id: fm.opportunity_id || null, contact_id: fm.contact_id || null, account_id: fm.account_id || null });
      toast.success('Filed on the record'); setLogging(null); setFolder('received'); load();
    } catch (e) { toast.error(errText(e, 'Could not log the e-mail')); }
    finally { setBusy(false); }
  };
  const saveTemplate = async () => {
    const t = tplEdit;
    if (!t.name?.trim() || !t.subject?.trim()) { toast.error('Name and subject are required'); return; }
    setBusy(true);
    try {
      const body = { name: t.name, category: t.category, subject: t.subject, body_html: textToHtml(t.body) };
      if (t.id) await api.put(`/crm/email-templates/${t.id}`, body); else await api.post('/crm/email-templates', body);
      toast.success('Template saved'); setTplEdit(null); loadTemplates();
    } catch (e) { toast.error(errText(e, 'Could not save the template')); }
    finally { setBusy(false); }
  };
  const deleteTemplate = async (id) => {
    try { await api.delete(`/crm/email-templates/${id}`); toast.success('Template deleted'); setTplEdit(null); loadTemplates(); }
    catch (e) { toast.error(errText(e, 'Could not delete')); }
  };

  const linked = e => [e.iem_no || e.lead_name, e.opportunity_name, e.contact_name, e.account_name].filter(Boolean).join(' · ');
  const cols = [
    { label: ['received', 'review'].includes(folder) ? 'Received' : folder === 'scheduled' ? 'Goes out' : 'Date', nowrap: true,
      get: e => fmtDT(e.status === 'received' ? e.received_at : e.status === 'scheduled' ? e.scheduled_at : (e.sent_at || e.created_at)) },
    { label: ['received', 'review'].includes(folder) ? 'From' : 'To', clip: true, get: e => (e.direction === 'inbound' ? [e.from_name, e.from_email && `<${e.from_email}>`].filter(Boolean).join(' ') : toList(e.to_emails).join(', ')) || '—' },
    ...(['received', 'review'].includes(folder) ? [{ label: 'Mailbox', get: e => e.mailbox_address || 'Logged by hand' }] : []),
    { label: 'Subject', strong: true, clip: true, get: e => e.subject || '(no subject)' },
    { label: 'Filed on', clip: true, get: e => linked(e) || <span className="mk-muted">Not linked</span> },
    { label: 'By', get: e => e.sent_by_name || (e.direction === 'outbound' && e.mailbox_address ? `${e.from_name || e.mailbox_address} (Outlook/Gmail)` : '—') },
    { label: 'Status', get: e => <><Badge value={e.status} tone={TONE[e.status]} />{e.opened_at && e.status === 'sent' ? <span className="mk-muted"> · opened</span> : null}</> },
  ];
  if (folder === 'failed') cols.push({ label: 'Why', clip: true, get: e => <span className="mk-warn-text">{e.send_error || '—'}</span> });

  const fm = compose?.form;
  const setFm = (k, v) => setCompose(c => ({ ...c, form: { ...c.form, [k]: v } }));
  const setLg = (k, v) => setLogging(l => ({ ...l, [k]: v }));
  const LinkFields = ({ form, setter }) => (<>
    <Field label="Enquiry"><select value={form.lead_id} onChange={e => setter('lead_id', e.target.value)}><option value="">None</option>{opts.leads.map(l => <option key={l.id} value={l.id}>{[l.iem_no, l.company_name].filter(Boolean).join(' · ')}</option>)}</select></Field>
    <Field label="Deal"><select value={form.opportunity_id} onChange={e => setter('opportunity_id', e.target.value)}><option value="">None</option>{opts.opps.map(o => <option key={o.id} value={o.id}>{o.opportunity_name}</option>)}</select></Field>
    <Field label="Contact"><select value={form.contact_id} onChange={e => setter('contact_id', e.target.value)}><option value="">None</option>{opts.contacts.map(c => <option key={c.id} value={c.id}>{[c.first_name, c.last_name].filter(Boolean).join(' ')}{c.account_name ? ` · ${c.account_name}` : ''}</option>)}</select></Field>
    <Field label="Customer" hint="Filled from the deal / contact / enquiry when left empty"><select value={form.account_id} onChange={e => setter('account_id', e.target.value)}><option value="">Automatic</option>{opts.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
  </>);
  const mailOk = res.company_mail?.configured;

  return (
    <CrmShell embedded={embedded} icon={Mail} title="CRM Email" readOnly={readOnly}
      subtitle="Write to a customer from the enquiry, deal or contact — every e-mail is filed on that record"
      actions={<>
        <Action icon={RefreshCw} onClick={load}>Refresh</Action>
        {canAdd && <Action icon={Inbox} onClick={() => setLogging({ from_email: '', subject: '', body: '', received_at: toLocalInput(new Date()), lead_id: '', opportunity_id: '', contact_id: '', account_id: '' })}>Log received e-mail</Action>}
        {canAdd && <Action icon={Plus} primary onClick={() => setCompose({ form: blankMail() })}>New e-mail</Action>}
      </>}>

      <div className={mailOk ? 'mk-card' : 'mk-error'} style={{ padding: '10px 14px', marginBottom: 12, fontSize: 13 }}>
        {mailOk
          ? <>E-mails go out from <strong>{res.company_mail.from}</strong> (the company mail server). Mail to the shared addresses (info@, sales@, enquiry@ — set in CRM Settings → Shared mailboxes) is read in and filed automatically.</>
          : <>The company mail server is not set up yet, so e-mails cannot go out. An admin sets it once in <strong>Platform &amp; Integrations → Integrations → SMTP</strong>. Until then you can save drafts and schedule. Shared mailboxes (CRM Settings → Shared mailboxes) still read incoming mail.</>}
      </div>

      <div className="mk-chips" style={{ marginBottom: 12 }}>
        {FOLDERS.map(x => {
          const n = x.id === 'sent' ? res.counts.sent : x.countKey ? res.counts[x.countKey] : null;
          return (
            <button key={x.id} type="button" className={`mk-btn mk-btn--sm ${folder === x.id ? 'mk-btn--primary' : 'mk-btn--ghost'}`} onClick={() => { setFolder(x.id); setPage(1); }}>
              {x.label}{n ? ` (${n})` : ''}
            </button>
          );
        })}
      </div>

      {isMailFolder && <>
        <Filters>
          <label>Search<input className="mk-search" value={f.search} onChange={e => set('search', e.target.value)} placeholder="Subject, address, customer, deal…" /></label>
          <label>Customer<select value={f.account_id} onChange={e => set('account_id', e.target.value)}><option value="">All</option>{opts.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
          <label>From<input type="date" value={f.from} onChange={e => set('from', e.target.value)} /></label>
          <label>To<input type="date" value={f.to} onChange={e => set('to', e.target.value)} /></label>
          <Spacer />
        </Filters>
        <MkTable cols={cols} rows={res.data} loading={loading} error={error} onOpen={openRow}
          empty={`Nothing in ${FOLDERS.find(x => x.id === folder)?.label}.`} />
        <Pager page={page} pages={Math.ceil(res.total / PER)} total={res.total} onPage={setPage} />
      </>}

      {folder === 'templates' && (
        <MkTable title="Templates" headRight={canAdd && <button type="button" className="mk-btn mk-btn--primary mk-btn--sm" onClick={() => setTplEdit({ name: '', category: 'follow_up', subject: '', body: '' })}><FileText size={13} /> New template</button>}
          rows={templates} onOpen={t => setTplEdit({ id: t.id, name: t.name, category: t.category || 'general', subject: t.subject, body: htmlToText(t.body_html) })}
          empty="No templates yet."
          cols={[{ label: 'Name', strong: true, get: t => t.name }, { label: 'Category', get: t => label(t.category) || '—' }, { label: 'Subject', clip: true, get: t => t.subject }]} />
      )}

      {folder === 'analytics' && (
        <div className="mk-card"><div className="mk-card-body">
          {!analytics ? <span className="mk-muted">Loading…</span> : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 16 }}>
              {[['Sent', analytics.total_sent], ['Opened', `${analytics.open_rate}%`], ['Clicked', `${analytics.click_rate}%`], ['Replies logged', `${analytics.reply_rate}%`]].map(([k, v]) => (
                <div key={k}><div className="mk-muted">{k}</div><div style={{ fontSize: 22, fontWeight: 700 }}>{v}</div></div>
              ))}
              <div className="mk-muted" style={{ gridColumn: '1 / -1' }}>Opens are counted only when “Track e-mail opens” is on in CRM Settings and the server has a public address.</div>
            </div>
          )}
        </div></div>
      )}

      {compose && (
        <FormDialog width={760} title={compose.id ? (compose.row?.status === 'failed' ? 'Failed e-mail' : compose.row?.status === 'scheduled' ? 'Scheduled e-mail' : 'Draft') : 'New e-mail'}
          subtitle={compose.row?.send_error ? `Not sent: ${compose.row.send_error}` : (mailOk ? `From ${res.company_mail.from} · replies come to you` : 'Mail server not set up — save as draft or schedule')}
          onClose={() => setCompose(null)} onSave={() => send(fm.when === 'later' ? 'schedule' : 'send')} saving={busy}
          saveLabel={fm.when === 'later' ? 'Schedule' : 'Send'}
          extra={<>
            {compose.id && canDelete && <button type="button" className="mk-btn mk-btn--danger" onClick={() => setPendingDelete(compose.id)}>Delete</button>}
            {compose.row?.status === 'scheduled' && <button type="button" className="pulse-btn-secondary" onClick={() => cancelSchedule(compose.row)}>Cancel schedule</button>}
            <button type="button" className="pulse-btn-secondary" disabled={busy} onClick={() => send('draft')}>Save draft</button>
          </>}>
          <Field label="Find who to write to" full hint="Search enquiries, deals and contacts — picking one fills To and files the e-mail on it">
            <input value={recSearch} onChange={e => setRecSearch(e.target.value)} placeholder="Type a customer, person or deal…" />
            {recipients.length > 0 && (
              <div style={{ maxHeight: 150, overflowY: 'auto', border: '1px solid var(--color-border, #e5e7eb)', borderRadius: 8, marginTop: 4 }}>
                {recipients.slice(0, 20).map(r => (
                  <button key={`${r.kind}${r.id}`} type="button" className="mk-link" style={{ display: 'block', width: '100%', textAlign: 'left', padding: '6px 10px' }} onClick={() => pickRecipient(r)}>
                    <Badge value={r.kind} text={label(r.kind)} tone="muted" /> {r.label}{r.person ? ` — ${r.person}` : ''} <span className="mk-muted">{r.email || 'no e-mail'}</span>
                  </button>
                ))}
              </div>
            )}
          </Field>
          <Field label="To" required full><input value={fm.to} onChange={e => setFm('to', e.target.value)} placeholder="name@customer.com, …" /></Field>
          <Field label="Cc" full><input value={fm.cc} onChange={e => setFm('cc', e.target.value)} /></Field>
          <Field label="Template"><select value={fm.template_id} onChange={e => applyTemplate(e.target.value)}><option value="">None</option>{templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select></Field>
          <Field label="Send">
            <select value={fm.when} onChange={e => setFm('when', e.target.value)}><option value="now">Now</option><option value="later">Later, at…</option></select>
          </Field>
          {fm.when === 'later' && <Field label="Send at" full><input type="datetime-local" value={fm.scheduled_at} onChange={e => setFm('scheduled_at', e.target.value)} /></Field>}
          <Field label="Subject" required full><input value={fm.subject} onChange={e => setFm('subject', e.target.value)} /></Field>
          <Field label="Message" full><textarea rows={8} value={fm.body} onChange={e => setFm('body', e.target.value)} /></Field>
          {LinkFields({ form: fm, setter: setFm })}
        </FormDialog>
      )}

      {viewing && (
        <FormDialog width={760} readOnly title={viewing.subject || '(no subject)'} badge={<Badge value={viewing.status} tone={TONE[viewing.status]} />}
          subtitle={viewing.direction === 'inbound' ? `From ${[viewing.from_name, viewing.from_email].filter(Boolean).join(' · ') || '—'} · ${fmtDT(viewing.received_at)}${viewing.mailbox_address ? ` · to ${viewing.mailbox_address}` : ''}` : `To ${toList(viewing.to_emails).join(', ')} · ${fmtDT(viewing.sent_at)}${viewing.sent_by_name ? ` · by ${viewing.sent_by_name}` : ''}`}
          onClose={() => { setViewing(null); setFiling(null); }}
          extra={<>
            {viewing.status === 'failed' && canAdd && <button type="button" className="pulse-btn-primary" disabled={busy} onClick={() => resend(viewing)}>Send again</button>}
            {viewing.review_status === 'to_review' && canEdit && <>
              <button type="button" className="mk-btn mk-btn--ghost" disabled={busy} onClick={ignoreIt}>Ignore</button>
              {canAdd && !viewing.lead_id && <button type="button" className="pulse-btn-secondary" disabled={busy} onClick={makeEnquiry}>Make an enquiry</button>}
              {!filing && <button type="button" className="pulse-btn-primary" disabled={busy} onClick={() => setFiling({ lead_id: '', opportunity_id: '', contact_id: '', account_id: '' })}>File on a record</button>}
            </>}
          </>}>
          {viewing.review_status === 'to_review' && filing && <>
            <div className="mk-form-note">Choose where this e-mail belongs:</div>
            {LinkFields({ form: filing, setter: (k, v) => setFiling(p => ({ ...p, [k]: v })) })}
            <div className="mk-field--full" style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="pulse-btn-primary" disabled={busy} onClick={fileIt}>File it</button>
              <button type="button" className="mk-btn mk-btn--ghost" onClick={() => setFiling(null)}>Cancel</button>
            </div>
          </>}
          <div className="mk-form-note">Filed on: {linked(viewing) || 'not linked'}{viewing.opened_at ? ` · opened ${fmtDT(viewing.opened_at)}` : ''}</div>
          <div className="mk-field--full" style={{ border: '1px solid var(--color-border, #eee)', borderRadius: 8, padding: 12, fontSize: 14, lineHeight: 1.5 }}
            dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(viewing.body_html || viewing.body_text || '') }} />
        </FormDialog>
      )}

      {logging && (
        <FormDialog title="Log a received e-mail" subtitle="A customer's reply that came to someone's own inbox — filed on the record so the team sees it"
          onClose={() => setLogging(null)} onSave={saveLog} saving={busy} saveLabel="File it">
          <Field label="From"><input value={logging.from_email} onChange={e => setLg('from_email', e.target.value)} placeholder="customer@…" /></Field>
          <Field label="Received"><input type="datetime-local" value={logging.received_at} onChange={e => setLg('received_at', e.target.value)} /></Field>
          <Field label="Subject" required full><input value={logging.subject} onChange={e => setLg('subject', e.target.value)} /></Field>
          <Field label="Message" full><textarea rows={6} value={logging.body} onChange={e => setLg('body', e.target.value)} placeholder="Paste the e-mail" /></Field>
          {LinkFields({ form: logging, setter: setLg })}
        </FormDialog>
      )}

      {tplEdit && (
        <FormDialog title={tplEdit.id ? 'Edit template' : 'New template'} onClose={() => setTplEdit(null)} onSave={saveTemplate} saving={busy}
          readOnly={tplEdit.id ? !canEdit : !canAdd}
          extra={tplEdit.id && canDelete && <button type="button" className="mk-btn mk-btn--danger" onClick={() => deleteTemplate(tplEdit.id)}>Delete</button>}>
          <Field label="Name" required><input value={tplEdit.name} onChange={e => setTplEdit(t => ({ ...t, name: e.target.value }))} /></Field>
          <Field label="Category"><select value={tplEdit.category} onChange={e => setTplEdit(t => ({ ...t, category: e.target.value }))}>{[...new Set([...CATEGORIES, tplEdit.category].filter(Boolean))].map(c => <option key={c} value={c}>{label(c)}</option>)}</select></Field>
          <Field label="Subject" required full><input value={tplEdit.subject} onChange={e => setTplEdit(t => ({ ...t, subject: e.target.value }))} /></Field>
          <Field label="Message" full><textarea rows={8} value={tplEdit.body} onChange={e => setTplEdit(t => ({ ...t, body: e.target.value }))} /></Field>
        </FormDialog>
      )}

      <ConfirmDialog open={pendingDelete !== null} title="Delete this e-mail?" message="Only drafts, scheduled and failed e-mails can be deleted." confirmLabel="Delete"
        variant="danger" onConfirm={remove} onCancel={() => setPendingDelete(null)} />
    </CrmShell>
  );
}
