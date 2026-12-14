/**
 * CRM Settings → Shared mailboxes (8 Dec 26).
 *
 * The company's shared addresses — info@, sales@, enquiry@ — never anyone's
 * personal mailbox. Pulse reads each one every 5 minutes and files every
 * e-mail on its customer, enquiry or deal. Mail from someone Pulse does not
 * know either becomes a New enquiry or waits in CRM Email → To review.
 * One mailbox can be "customers reply here": CRM and Marketing e-mails then ask
 * customers to reply to it, so their answers come back into Pulse by themselves.
 */
import { useCallback, useEffect, useState } from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { Badge, MkTable, FormDialog, Field, fmtDT, errText, label } from '../crmShared';

const PROVIDERS = [
  { name: 'Google Workspace (Gmail)', host: 'imap.gmail.com', port: 993, hint: 'Turn on IMAP in Gmail settings and use an app password.' },
  { name: 'Microsoft 365 / Outlook', host: 'outlook.office365.com', port: 993, hint: 'IMAP must be allowed for the mailbox in Microsoft 365 admin.' },
  { name: 'Zoho Mail (India)', host: 'imap.zoho.in', port: 993, hint: 'Enable IMAP access in Zoho Mail settings.' },
  { name: 'Hosting / cPanel mail', host: 'mail.yourdomain.com', port: 993, hint: 'Usually mail.<your domain>, port 993 with SSL.' },
];
const blank = () => ({
  address: '', label: '', purpose: 'enquiries', new_sender_action: 'review', is_reply_to: false,
  imap_host: '', imap_port: 993, imap_secure: true, username: '', password: '', folder: 'INBOX', first_sync_days: 30, is_active: true,
  read_sent: true, sent_folder: '',
});

export default function SharedMailboxesTab({ readOnly }) {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [pendingRemove, setPendingRemove] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api.get('/crm/shared-mailboxes'); setRows(r.data?.data || []); }
    catch (e) { toast.error(errText(e, 'Could not load mailboxes')); }
    finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { load(); }, [load]);

  const open = (m) => { setTestResult(null); setDialog(m ? { id: m.id, row: m, form: { ...blank(), ...m, sent_folder: m.sent_folder || '', password: '' } } : { form: blank() }); };
  const fm = dialog?.form;
  const setFm = (k, v) => setDialog(d => ({ ...d, form: { ...d.form, [k]: v } }));

  const save = async () => {
    setBusy(true);
    try {
      const body = { ...fm, username: fm.username || fm.address };
      if (!body.password) delete body.password;
      if (dialog.id) await api.put(`/crm/shared-mailboxes/${dialog.id}`, body);
      else await api.post('/crm/shared-mailboxes', body);
      toast.success(dialog.id ? 'Mailbox saved' : 'Mailbox connected — Pulse reads it every 5 minutes');
      setDialog(null); load();
    } catch (e) { toast.error(errText(e, 'Could not save')); }
    finally { setBusy(false); }
  };
  const test = async () => {
    setBusy(true); setTestResult(null);
    try {
      const r = await api.post('/crm/shared-mailboxes/test', { ...fm, id: dialog.id, username: fm.username || fm.address });
      setTestResult(r.data?.data || null);
    } catch (e) { setTestResult({ ok: false, error: errText(e, 'Test failed') }); }
    finally { setBusy(false); }
  };
  const syncNow = async (m) => {
    setBusy(true);
    try {
      const r = await api.post(`/crm/shared-mailboxes/${m.id}/sync`);
      const d = r.data?.data || {};
      if (d.ok === false) toast.error(d.error || 'Could not read the mailbox');
      else toast.success(`${d.read || 0} received · ${d.filed || 0} filed · ${d.enquiries || 0} new enquiries · ${d.review || 0} to review · ${d.sent || 0} sent from Outlook/Gmail`);
      load();
    } catch (e) { toast.error(errText(e, 'Could not read the mailbox')); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    const id = pendingRemove; setPendingRemove(null);
    try { await api.delete(`/crm/shared-mailboxes/${id}`); toast.success('Disconnected — e-mails already filed stay on their records'); setDialog(null); load(); }
    catch (e) { toast.error(errText(e, 'Could not disconnect')); }
  };

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <div className="mk-card" style={{ padding: '12px 16px', fontSize: 13, color: 'var(--color-text-secondary, #4b5563)' }}>
        Connect the company’s shared addresses — <strong>info@, sales@, enquiry@</strong> — never anyone’s personal mailbox.
        Pulse reads each one every 5 minutes — what arrives, and (if on) what the team sends as that address from Outlook or Gmail — and files every e-mail on its customer, enquiry or deal. Mail from someone new either
        becomes an enquiry or waits in <strong>CRM Email → To review</strong>. Sending still uses the company mail server
        (Platform &amp; Integrations → SMTP).
      </div>
      <MkTable title={`Shared mailboxes (${rows.length})`} rows={rows} loading={loading} onOpen={open}
        headRight={!readOnly && <button type="button" className="mk-btn mk-btn--primary mk-btn--sm" onClick={() => open(null)}><Plus size={13} /> Connect a mailbox</button>}
        empty="No shared mailbox connected yet. Connect info@, sales@ or enquiry@ to have their e-mails filed automatically."
        cols={[
          { label: 'Address', strong: true, get: m => <>{m.address}{m.is_reply_to && <> <Badge value="reply" text="Customers reply here" tone="purple" /></>}</> },
          { label: 'Purpose', get: m => label(m.purpose) },
          { label: 'New senders', get: m => (m.new_sender_action === 'enquiry' ? 'Create an enquiry' : 'To review') },
          { label: 'Reads', get: m => (m.read_sent ? 'Inbox + Sent' : 'Inbox') },
          { label: 'Last checked', nowrap: true, get: m => (m.last_synced_at ? fmtDT(m.last_synced_at) : 'Not yet') },
          { label: 'Status', get: m => (!m.is_active ? <Badge value="paused" text="Paused" tone="muted" />
            : m.last_error ? <span className="mk-warn-text" title={m.last_error}>{m.last_error}</span>
            : <Badge value="ok" text="Working" tone="ok" />) },
          { label: 'To review', num: true, get: m => m.to_review || 0 },
          ...(!readOnly ? [{ label: '', get: m => <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" disabled={busy || !m.is_active} onClick={() => syncNow(m)}><RefreshCw size={12} /> Check now</button> }] : []),
        ]} />

      {dialog && (
        <FormDialog width={760} title={dialog.id ? dialog.row.address : 'Connect a shared mailbox'}
          subtitle={dialog.id ? `${dialog.row.messages_read || 0} received and ${dialog.row.sent_read || 0} sent e-mails read so far` : 'The mailbox’s IMAP details come from your e-mail provider'}
          onClose={() => setDialog(null)} onSave={save} saving={busy} readOnly={readOnly}
          saveLabel={dialog.id ? 'Save' : 'Connect'}
          extra={!readOnly && <>
            {dialog.id && <button type="button" className="mk-btn mk-btn--danger" onClick={() => setPendingRemove(dialog.id)}>Disconnect</button>}
            <button type="button" className="pulse-btn-secondary" disabled={busy} onClick={test}>{busy ? 'Testing…' : 'Test connection'}</button>
          </>}>
          {testResult && (
            <div className={testResult.ok ? 'mk-card mk-field--full' : 'mk-error mk-field--full'} style={{ padding: '8px 12px' }}>
              {testResult.ok ? `Connected — ${testResult.messages ?? 0} e-mails in ${fm.folder || 'INBOX'}.` : testResult.error}
            </div>
          )}
          <Field label="Company address" required><input value={fm.address} onChange={e => setFm('address', e.target.value)} placeholder="sales@manifest.in" /></Field>
          <Field label="Name shown"><input value={fm.label || ''} onChange={e => setFm('label', e.target.value)} placeholder="Sales" /></Field>
          <Field label="Purpose">
            <select value={fm.purpose} onChange={e => setFm('purpose', e.target.value)}>
              <option value="enquiries">Enquiries (enquiry@, info@)</option><option value="sales">Sales (sales@)</option><option value="general">General</option>
            </select>
          </Field>
          <Field label="Mail from someone new" hint="Known customers, contacts and enquiries are always filed automatically">
            <select value={fm.new_sender_action} onChange={e => setFm('new_sender_action', e.target.value)}>
              <option value="review">Wait in “To review”</option><option value="enquiry">Create a New enquiry automatically</option>
            </select>
          </Field>
          <label className="mk-field mk-field--full" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start', gap: 8, fontWeight: 500 }}>
            <input type="checkbox" style={{ width: 16, height: 16, flex: '0 0 auto', margin: 0 }} checked={!!fm.is_reply_to} onChange={e => setFm('is_reply_to', e.target.checked)} />
            <span>Customers reply here — CRM and Marketing e-mails ask customers to reply to this address, so replies come back into Pulse</span>
          </label>
          <div className="mk-form-note">Mail server (IMAP) — common providers:{' '}
            {PROVIDERS.map(p => (
              <button key={p.host} type="button" className="mk-link" style={{ marginRight: 10 }} title={p.hint}
                onClick={() => setDialog(d => ({ ...d, form: { ...d.form, imap_host: p.host, imap_port: p.port, imap_secure: true } }))}>{p.name}</button>
            ))}
          </div>
          <Field label="IMAP server" required><input value={fm.imap_host} onChange={e => setFm('imap_host', e.target.value)} placeholder="imap.gmail.com" /></Field>
          <Field label="Port"><input type="number" value={fm.imap_port} onChange={e => setFm('imap_port', e.target.value)} /></Field>
          <Field label="Username" hint="Usually the address itself"><input value={fm.username || ''} onChange={e => setFm('username', e.target.value)} placeholder={fm.address || 'sales@manifest.in'} /></Field>
          <Field label={dialog.id ? 'Password (leave empty to keep)' : 'Password'} required={!dialog.id} hint="Stored encrypted. Use an app password if the mailbox has two-step login.">
            <input type="password" autoComplete="new-password" value={fm.password} onChange={e => setFm('password', e.target.value)} />
          </Field>
          <Field label="Folder"><input value={fm.folder} onChange={e => setFm('folder', e.target.value)} /></Field>
          <Field label="First read: last N days" hint="Only for the first read; after that only new mail"><input type="number" min="1" max="365" value={fm.first_sync_days} onChange={e => setFm('first_sync_days', e.target.value)} /></Field>
          <label className="mk-field" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start', gap: 8, fontWeight: 500 }}>
            <input type="checkbox" style={{ width: 16, height: 16, flex: '0 0 auto', margin: 0 }} checked={fm.imap_secure !== false} onChange={e => setFm('imap_secure', e.target.checked)} /><span>SSL / TLS</span>
          </label>
          <label className="mk-field mk-field--full" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start', gap: 8, fontWeight: 500 }}>
            <input type="checkbox" style={{ width: 16, height: 16, flex: '0 0 auto', margin: 0 }} checked={!!fm.read_sent} onChange={e => setFm('read_sent', e.target.checked)} />
            <span>Also read the Sent folder — e-mails the team sends as this address from Outlook or Gmail. Only mail to customers, contacts and enquiries is kept.</span>
          </label>
          {fm.read_sent && <Field label="Sent folder" hint="Leave empty to find it automatically (e.g. “Sent Items”, “[Gmail]/Sent Mail”)"><input value={fm.sent_folder || ''} onChange={e => setFm('sent_folder', e.target.value)} placeholder="Automatic" /></Field>}
          <label className="mk-field" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start', gap: 8, fontWeight: 500 }}>
            <input type="checkbox" style={{ width: 16, height: 16, flex: '0 0 auto', margin: 0 }} checked={fm.is_active !== false} onChange={e => setFm('is_active', e.target.checked)} /><span>Read this mailbox</span>
          </label>
        </FormDialog>
      )}
      <ConfirmDialog open={pendingRemove !== null} title="Disconnect this mailbox?" message="Pulse stops reading it. E-mails already filed stay on their records."
        confirmLabel="Disconnect" variant="danger" onConfirm={remove} onCancel={() => setPendingRemove(null)} />
    </div>
  );
}
