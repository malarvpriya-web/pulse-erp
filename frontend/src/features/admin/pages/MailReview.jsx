/**
 * Settings → Mail Review (8 Dec 26) — super admin only.
 *
 * Owner: "when I give someone a company e-mail ID, I want to see what they send
 * and receive, whenever I need." Pulse copies each added company address in
 * the background (every 10 minutes) so the mail can be read here later —
 * including e-mails deleted from the mailbox afterwards. Google Workspace is
 * connected once with a read-only service account; no employee passwords.
 *
 * Separate from CRM. Only super admin can open this page or its API, and every
 * look is recorded in the Access log.
 */
import { useCallback, useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import { ShieldCheck, Plus, RefreshCw } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import ConfirmDialog from '@/components/core/ConfirmDialog';
import { CrmShell, Action, Filters, Spacer, Badge, MkTable, FormDialog, Field, fmtDT, errText, Pager } from '@/features/crm/crmShared';

const TABS = [['read', 'Read mail'], ['addresses', 'E-mail IDs'], ['log', 'Access log'], ['settings', 'Google Workspace']];
const arr = d => (Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : Array.isArray(d?.employees) ? d.employees : []);
const list = v => (Array.isArray(v) ? v : []).join(', ');

export default function MailReview({ embedded }) {
  const toast = useToast();
  const [tab, setTab] = useState('read');
  const [accounts, setAccounts] = useState([]);
  const [settings, setSettings] = useState(null);
  const [people, setPeople] = useState([]);
  const [busy, setBusy] = useState(false);
  // read
  const [acc, setAcc] = useState('');
  const [f, setF] = useState({ direction: '', search: '', person: '', from: '', to: '', deleted: '', attachments: '' });
  const [page, setPage] = useState(1);
  const [msgs, setMsgs] = useState({ data: [], total: 0 });
  const [loading, setLoading] = useState(false);
  const [viewing, setViewing] = useState(null);
  // addresses
  const [dialog, setDialog] = useState(null);
  const [pendingRemove, setPendingRemove] = useState(null);
  // log + settings
  const [log, setLog] = useState([]);
  const [keyText, setKeyText] = useState('');
  const [domain, setDomain] = useState('');

  const loadAccounts = useCallback(async () => {
    try { const r = await api.get('/mail-review/accounts'); setAccounts(arr(r.data)); }
    catch (e) { toast.error(errText(e, 'Could not load e-mail IDs')); }
  }, [toast]);
  const loadSettings = useCallback(async () => {
    try { const r = await api.get('/mail-review/settings'); setSettings(r.data); setDomain(r.data?.google?.domain || ''); } catch { /* shown as not connected */ }
  }, []);
  useEffect(() => { loadAccounts(); loadSettings(); api.get('/employees', { params: { limit: 1000 } }).then(r => setPeople(arr(r.data))).catch(() => {}); }, [loadAccounts, loadSettings]);
  useEffect(() => { if (!acc && accounts[0]) setAcc(String(accounts[0].id)); }, [accounts, acc]);

  const loadMsgs = useCallback(async () => {
    if (!acc) return;
    setLoading(true);
    try {
      const r = await api.get(`/mail-review/accounts/${acc}/messages`, { params: { page, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)) } });
      setMsgs({ data: r.data?.data || [], total: r.data?.total || 0 });
    } catch (e) { toast.error(errText(e, 'Could not load mail')); }
    finally { setLoading(false); }
  }, [acc, f, page, toast]);
  useEffect(() => { if (tab === 'read') { const t = setTimeout(loadMsgs, 300); return () => clearTimeout(t); } return undefined; }, [tab, loadMsgs]);
  useEffect(() => { if (tab === 'log') api.get('/mail-review/access-log').then(r => setLog(arr(r.data))).catch(() => {}); }, [tab]);

  const set = (k, v) => { setF(p => ({ ...p, [k]: v })); setPage(1); };
  const openMsg = async (m) => {
    try { const r = await api.get(`/mail-review/messages/${m.id}`); setViewing(r.data?.data); }
    catch (e) { toast.error(errText(e, 'Could not open the e-mail')); }
  };

  const saveAccount = async () => {
    setBusy(true);
    try {
      const body = { ...dialog.form }; if (!body.password) delete body.password;
      if (dialog.id) await api.put(`/mail-review/accounts/${dialog.id}`, body);
      else await api.post('/mail-review/accounts', body);
      toast.success(dialog.id ? 'Saved' : 'Added — copying starts within 10 minutes (or use “Copy now”)');
      setDialog(null); loadAccounts();
    } catch (e) { toast.error(errText(e, 'Could not save')); }
    finally { setBusy(false); }
  };
  const testAccount = async (a) => {
    setBusy(true);
    try {
      const r = await api.post(`/mail-review/accounts/${a.id}/test`);
      const d = r.data?.data || {};
      if (d.ok) toast.success(`Connected — ${d.messages ?? '?'} e-mails in the mailbox`); else toast.error(d.error || 'Could not connect');
    } catch (e) { toast.error(errText(e, 'Could not connect')); }
    finally { setBusy(false); }
  };
  const syncAccount = async (a) => {
    setBusy(true);
    try {
      const r = await api.post(`/mail-review/accounts/${a.id}/sync`);
      const d = r.data?.data || {};
      if (d.ok) toast.success(`${d.added || 0} new e-mails copied`); else toast.error(d.error || 'Could not copy');
      loadAccounts();
    } catch (e) { toast.error(errText(e, 'Could not copy')); }
    finally { setBusy(false); }
  };
  const removeAccount = async () => {
    const { id, keep } = pendingRemove; setPendingRemove(null);
    try { await api.delete(`/mail-review/accounts/${id}`, { params: { keep_archive: keep ? 'true' : 'false' } }); toast.success('Stopped copying'); setDialog(null); loadAccounts(); }
    catch (e) { toast.error(errText(e, 'Could not remove')); }
  };
  const saveKey = async () => {
    setBusy(true);
    try {
      const r = await api.put('/mail-review/settings', { service_account_json: keyText, domain });
      toast.success(`Google Workspace connected (${r.data?.client_email})`); setKeyText(''); loadSettings();
    } catch (e) { toast.error(errText(e, 'Could not save the key')); }
    finally { setBusy(false); }
  };

  const fm = dialog?.form;
  const setFm = (k, v) => setDialog(d => ({ ...d, form: { ...d.form, [k]: v } }));
  const personName = p => p.name || [p.first_name, p.last_name].filter(Boolean).join(' ') || `#${p.id}`;
  const current = accounts.find(a => String(a.id) === String(acc));
  const g = settings?.google || {};

  return (
    <CrmShell embedded={embedded} icon={ShieldCheck} eyebrow="Settings · Super admin only" title="Mail Review"
      subtitle="What a company e-mail ID sent and received — copied in the background, read whenever you need"
      actions={<Action icon={RefreshCw} onClick={() => { loadAccounts(); if (tab === 'read') loadMsgs(); }}>Refresh</Action>}>

      <div className="mk-card" style={{ padding: '10px 14px', marginBottom: 12, fontSize: 13 }}>
        <strong>Only you (super admin) can see this page.</strong> Every time an e-mail ID is opened, searched or read it is written to the
        Access log. Use it for company-issued e-mail IDs only, and make sure staff have been told in writing (appointment letter or IT policy)
        that company e-mail may be reviewed by management.
      </div>

      <div className="mk-chips" style={{ marginBottom: 12 }}>
        {TABS.map(([k, t]) => (
          <button key={k} type="button" className={`mk-btn mk-btn--sm ${tab === k ? 'mk-btn--primary' : 'mk-btn--ghost'}`} onClick={() => setTab(k)}>{t}</button>
        ))}
      </div>

      {tab === 'read' && (accounts.length === 0
        ? <div className="mk-card mk-empty"><p>No company e-mail ID added yet.</p><div className="mk-empty-actions"><button type="button" className="mk-btn mk-btn--primary" onClick={() => setTab(g.connected ? 'addresses' : 'settings')}>{g.connected ? 'Add an e-mail ID' : 'Connect Google Workspace first'}</button></div></div>
        : <>
          <Filters>
            <label>E-mail ID<select value={acc} onChange={e => { setAcc(e.target.value); setPage(1); }}>
              {accounts.map(a => <option key={a.id} value={a.id}>{a.address}{a.person_name || a.employee_name ? ` — ${a.person_name || a.employee_name}` : ''}</option>)}
            </select></label>
            <label>Show<select value={f.direction} onChange={e => set('direction', e.target.value)}><option value="">Received and sent</option><option value="received">Received</option><option value="sent">Sent</option></select></label>
            <label>Words<input className="mk-search" value={f.search} onChange={e => set('search', e.target.value)} placeholder="Subject or message text" /></label>
            <label>With person / domain<input value={f.person} onChange={e => set('person', e.target.value)} placeholder="e.g. gmail.com or name@" /></label>
            <label>From<input type="date" value={f.from} onChange={e => set('from', e.target.value)} /></label>
            <label>To<input type="date" value={f.to} onChange={e => set('to', e.target.value)} /></label>
            <label>Only<select value={f.deleted || f.attachments ? (f.deleted ? 'deleted' : 'attachments') : ''} onChange={e => { set('deleted', e.target.value === 'deleted' ? '1' : ''); set('attachments', e.target.value === 'attachments' ? '1' : ''); }}>
              <option value="">All</option><option value="deleted">Deleted from the mailbox</option><option value="attachments">With attachments</option>
            </select></label>
            <Spacer />
          </Filters>
          {current && <div className="mk-muted" style={{ margin: '0 0 8px 2px' }}>
            {current.received} received · {current.sent} sent · {current.deleted} later deleted in the mailbox · last copied {current.last_synced_at ? fmtDT(current.last_synced_at) : 'not yet'}
            {current.last_error && <span className="mk-warn-text"> · {current.last_error}</span>}
          </div>}
          <MkTable rows={msgs.data} loading={loading} onOpen={openMsg} empty="No e-mails match."
            cols={[
              { label: 'Date', nowrap: true, get: m => fmtDT(m.mail_date) },
              { label: '', get: m => <Badge value={m.direction} text={m.direction === 'sent' ? 'Sent' : 'Received'} tone={m.direction === 'sent' ? 'purple' : 'info'} /> },
              { label: 'From / To', clip: true, get: m => (m.direction === 'sent' ? `To ${list(m.to_emails)}` : (m.from_name ? `${m.from_name} <${m.from_email}>` : m.from_email)) },
              { label: 'Subject', strong: true, clip: true, get: m => m.subject },
              { label: 'Preview', clip: true, get: m => <span className="mk-muted">{m.snippet}</span> },
              { label: '', get: m => <>{(m.attachment_names || []).length > 0 && <span title={list(m.attachment_names)}>📎 </span>}{m.deleted_in_mailbox && <Badge value="deleted" text="Deleted in mailbox" tone="bad" />}</> },
            ]} />
          <Pager page={page} pages={Math.ceil(msgs.total / 50)} total={msgs.total} onPage={setPage} />
        </>)}

      {tab === 'addresses' && (
        <MkTable title={`Company e-mail IDs (${accounts.length})`} rows={accounts}
          onOpen={a => setDialog({ id: a.id, row: a, form: { address: a.address, person_name: a.person_name || '', employee_id: a.employee_id || '', method: a.method, imap_host: a.imap_host || '', imap_port: a.imap_port || 993, username: a.username || '', password: '', first_sync_days: a.first_sync_days, is_active: a.is_active } })}
          headRight={<button type="button" className="mk-btn mk-btn--primary mk-btn--sm" onClick={() => setDialog({ form: { address: '', person_name: '', employee_id: '', method: 'google', imap_host: '', imap_port: 993, username: '', password: '', first_sync_days: 90, is_active: true } })}><Plus size={13} /> Add e-mail ID</button>}
          empty={g.connected ? 'No e-mail ID added yet.' : 'Connect Google Workspace first (Google Workspace tab), then add e-mail IDs.'}
          cols={[
            { label: 'E-mail ID', strong: true, get: a => a.address },
            { label: 'Person', get: a => a.person_name || a.employee_name || '—' },
            { label: 'Received', num: true, get: a => a.received },
            { label: 'Sent', num: true, get: a => a.sent },
            { label: 'Deleted in mailbox', num: true, get: a => a.deleted },
            { label: 'Last copied', nowrap: true, get: a => (a.last_synced_at ? fmtDT(a.last_synced_at) : 'Not yet') },
            { label: 'Status', get: a => (!a.is_active ? <Badge value="paused" text="Paused" tone="muted" /> : a.last_error ? <span className="mk-warn-text" title={a.last_error}>{a.last_error}</span> : <Badge value="ok" text="Copying" tone="ok" />) },
            { label: '', get: a => <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" disabled={busy} onClick={() => testAccount(a)}>Test</button>
              <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" disabled={busy || !a.is_active} onClick={() => syncAccount(a)}>Copy now</button>
            </div> },
          ]} />
      )}

      {tab === 'log' && (
        <MkTable title="Access log — every look at Mail Review" rows={log} empty="Nothing recorded yet."
          cols={[
            { label: 'When', nowrap: true, get: l => fmtDT(l.created_at) },
            { label: 'Who', get: l => l.user_name || `User #${l.user_id}` },
            { label: 'Did', get: l => ({ open_mailbox: 'Opened mailbox', search: 'Searched', open_message: 'Read an e-mail', add_address: 'Added e-mail ID', change_address: 'Changed e-mail ID', remove_address: 'Removed e-mail ID', settings: 'Changed Google connection' }[l.action] || l.action) },
            { label: 'Detail', clip: true, get: l => l.detail || l.address || '—' },
          ]} />
      )}

      {tab === 'settings' && (
        <div className="mk-card"><div className="mk-card-body" style={{ display: 'grid', gap: 12, fontSize: 13.5, maxWidth: 820 }}>
          <div>{g.connected
            ? <><Badge value="ok" text="Connected" tone="ok" /> Service account <strong>{g.client_email}</strong>{g.domain ? <> for <strong>{g.domain}</strong></> : null}.</>
            : <><Badge value="no" text="Not connected" tone="muted" /> Connect once; after that you only add e-mail IDs.</>}</div>
          <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 6 }}>
            <li>In <strong>Google Cloud Console</strong>, create a project, enable the <strong>Gmail API</strong>, create a <strong>service account</strong> and download its <strong>JSON key</strong>.</li>
            <li>In <strong>Google Admin → Security → Access and data control → API controls → Domain-wide delegation</strong>, add the service account’s <strong>Client ID</strong>{g.client_id ? <> (<code>{g.client_id}</code>)</> : null} with this one scope: <code>{settings?.scope || 'https://www.googleapis.com/auth/gmail.readonly'}</code>. It is read-only: Pulse can never send, delete or change mail.</li>
            <li>Paste the JSON key below and save. Then add e-mail IDs in the <strong>E-mail IDs</strong> tab.</li>
          </ol>
          <Field label="Service account JSON key" full><textarea rows={6} value={keyText} onChange={e => setKeyText(e.target.value)} placeholder='{"type": "service_account", "client_email": "...", "private_key": "...", ...}' style={{ fontFamily: 'monospace', fontSize: 12 }} /></Field>
          <Field label="Company domain"><input value={domain} onChange={e => setDomain(e.target.value)} placeholder="manifest.in" /></Field>
          <div><button type="button" className="pulse-btn-primary" disabled={busy || !keyText.trim()} onClick={saveKey}>{g.connected ? 'Replace key' : 'Connect Google Workspace'}</button>
            <span className="mk-muted"> The key is stored encrypted and never shown again.</span></div>
        </div></div>
      )}

      {viewing && (
        <FormDialog width={820} readOnly title={viewing.subject || '(no subject)'}
          badge={<>{viewing.direction === 'sent' ? <Badge value="sent" text="Sent" tone="purple" /> : <Badge value="received" text="Received" tone="info" />}{viewing.deleted_in_mailbox && <> <Badge value="deleted" text="Deleted in mailbox" tone="bad" /></>}</>}
          subtitle={`${fmtDT(viewing.mail_date)} · ${viewing.account_address}`} onClose={() => setViewing(null)}>
          <div className="mk-form-note">
            <div><strong>From:</strong> {viewing.from_name ? `${viewing.from_name} <${viewing.from_email}>` : viewing.from_email}</div>
            <div><strong>To:</strong> {list(viewing.to_emails) || '—'}</div>
            {(viewing.cc_emails || []).length > 0 && <div><strong>Cc:</strong> {list(viewing.cc_emails)}</div>}
            {(viewing.bcc_emails || []).length > 0 && <div><strong>Bcc:</strong> {list(viewing.bcc_emails)}</div>}
            {(viewing.attachment_names || []).length > 0 && <div><strong>Attachments:</strong> {list(viewing.attachment_names)} <span className="mk-muted">(names only)</span></div>}
          </div>
          <div className="mk-field--full" style={{ border: '1px solid var(--color-border, #eee)', borderRadius: 8, padding: 12, fontSize: 14, lineHeight: 1.5, maxHeight: 460, overflowY: 'auto' }}
            dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(viewing.body_html || viewing.body_text || '') }} />
        </FormDialog>
      )}

      {dialog && (
        <FormDialog title={dialog.id ? dialog.row.address : 'Add a company e-mail ID'} subtitle="Copying runs in the background; nothing in the mailbox is changed"
          onClose={() => setDialog(null)} onSave={saveAccount} saving={busy} saveLabel={dialog.id ? 'Save' : 'Add'}
          extra={dialog.id && <>
            <button type="button" className="mk-btn mk-btn--danger" onClick={() => setPendingRemove({ id: dialog.id, keep: true })}>Stop copying</button>
          </>}>
          <Field label="Company e-mail ID" required><input value={fm.address} onChange={e => setFm('address', e.target.value)} placeholder="ravi@manifest.in" /></Field>
          <Field label="Person"><select value={fm.employee_id} onChange={e => { const p = people.find(x => String(x.id) === e.target.value); setDialog(d => ({ ...d, form: { ...d.form, employee_id: e.target.value, person_name: p ? personName(p) : d.form.person_name } })); }}>
            <option value="">— or type a name below —</option>{people.map(p => <option key={p.id} value={p.id}>{personName(p)}</option>)}
          </select></Field>
          <Field label="Name shown"><input value={fm.person_name} onChange={e => setFm('person_name', e.target.value)} placeholder="Ravi (Sales)" /></Field>
          <Field label="Copy past mail: last N days" hint="Only for the first copy; after that, new mail as it comes"><input type="number" min="1" max="3650" value={fm.first_sync_days} onChange={e => setFm('first_sync_days', e.target.value)} /></Field>
          <Field label="Mailbox is on">
            <select value={fm.method} onChange={e => setFm('method', e.target.value)}><option value="google">Google Workspace (no password needed)</option><option value="imap">Other mail server (needs its password)</option></select>
          </Field>
          {fm.method === 'imap' && <>
            <Field label="IMAP server"><input value={fm.imap_host} onChange={e => setFm('imap_host', e.target.value)} placeholder="mail.manifest.in" /></Field>
            <Field label="Port"><input type="number" value={fm.imap_port} onChange={e => setFm('imap_port', e.target.value)} /></Field>
            <Field label="Username"><input value={fm.username} onChange={e => setFm('username', e.target.value)} placeholder={fm.address} /></Field>
            <Field label={dialog.id ? 'Password (empty = keep)' : 'Password'}><input type="password" autoComplete="new-password" value={fm.password} onChange={e => setFm('password', e.target.value)} /></Field>
          </>}
          <label className="mk-field" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start', gap: 8, fontWeight: 500 }}>
            <input type="checkbox" style={{ width: 16, height: 16, flex: '0 0 auto', margin: 0 }} checked={fm.is_active !== false} onChange={e => setFm('is_active', e.target.checked)} /><span>Keep copying</span>
          </label>
        </FormDialog>
      )}
      <ConfirmDialog open={!!pendingRemove} title="Stop copying this e-mail ID?"
        message="Copying stops. E-mails already copied are kept and can still be read here." confirmLabel="Stop copying"
        variant="danger" onConfirm={removeAccount} onCancel={() => setPendingRemove(null)} />
    </CrmShell>
  );
}
