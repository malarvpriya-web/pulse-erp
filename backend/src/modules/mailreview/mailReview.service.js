/**
 * mailReview.service.js — archive of company e-mail IDs for the owner (8 Dec 26).
 *
 * Copies what each company address sends and receives into
 * mail_review_messages, in the background, so it can be reviewed whenever
 * needed — including mail deleted from the mailbox afterwards.
 *
 * Google Workspace (normal): one service account with domain-wide delegation,
 * scope gmail.readonly, impersonating each address. Pulse can only READ; it
 * never sends, deletes or changes anything in the mailbox. Trash is included,
 * and a message in Trash is marked deleted_in_mailbox.
 * IMAP (fallback, non-Google mail): the address's own login; Inbox + Sent.
 *
 * Super admin only — enforced by the route (allowRoles('super_admin')).
 */
import pool from '../../config/db.js';
import { encrypt, decrypt } from '../integrations/integrationConfig.js';

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const seal = (obj) => encrypt(obj);
export const open = (enc) => decrypt(enc) || {};
const norm = (a) => String(a || '').trim().toLowerCase();
const addrs = (v) => (v?.value || []).map(x => norm(x.address)).filter(Boolean);

function friendly(err) {
  const m = String(err?.response?.data?.error_description || err?.response?.data?.error?.message || err?.message || err || '');
  if (/unauthorized_client|Client is unauthorized/i.test(m)) return 'Google refused: the service account is not allowed for Gmail yet — in Google Admin → Security → API controls → Domain-wide delegation, add its Client ID with the scope gmail.readonly';
  if (/invalid_grant|Invalid email or User ID|not found/i.test(m)) return 'Google does not know this address in your Workspace — check the spelling';
  if (/Mail service not enabled/i.test(m)) return 'Gmail is not switched on for this user in Google Workspace';
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timeout/i.test(m)) return 'Could not reach the mail server — check the connection details';
  if (/AUTHENTICATIONFAILED|Invalid credentials|LOGIN failed|authentication/i.test(m)) return 'The mail server refused the login — check the username and password';
  return m.slice(0, 300) || 'Could not read the mailbox';
}

/** Store one parsed message once. Returns true when it was new. */
export async function storeMessage(account, p, { providerId, threadId = null, direction, deleted = false, date = null }) {
  const html = p.html || (p.text ? String(p.text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>') : '');
  const { rows: [r] } = await pool.query(
    `INSERT INTO mail_review_messages
       (company_id, account_id, provider_id, message_id, thread_id, direction, from_email, from_name,
        to_emails, cc_emails, bcc_emails, subject, snippet, body_html, body_text, attachment_names, mail_date, deleted_in_mailbox)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16::jsonb,$17,$18)
     ON CONFLICT (account_id, provider_id) DO UPDATE SET deleted_in_mailbox = mail_review_messages.deleted_in_mailbox OR EXCLUDED.deleted_in_mailbox
     RETURNING (xmax = 0) AS inserted`,
    [account.company_id, account.id, String(providerId).slice(0, 200), p.messageId || null, threadId, direction,
     norm(p.from?.value?.[0]?.address) || null, (p.from?.value?.[0]?.name || '').slice(0, 200) || null,
     JSON.stringify(addrs(p.to)), JSON.stringify(addrs(p.cc)), JSON.stringify(addrs(p.bcc)),
     p.subject || '(no subject)', String(p.text || '').replace(/\s+/g, ' ').trim().slice(0, 240), html, p.text || null,
     JSON.stringify((p.attachments || []).map(a => a.filename || 'attachment').slice(0, 50)), date || p.date || null, !!deleted]);
  return !!r?.inserted;   // xmax = 0 → a new row, not the conflict update
}

/* ── Google Workspace ─────────────────────────────────────────────────── */

async function gmailFor(companyId, address) {
  const { rows: [s] } = await pool.query(`SELECT * FROM mail_review_settings WHERE company_id = $1`, [companyId]);
  const key = open(s?.google_key_enc);
  if (!key.client_email || !key.private_key) throw new Error('Google Workspace is not connected — add the service-account key in Mail Review → Settings');
  const { google } = await import('googleapis');
  const auth = new google.auth.JWT({ email: key.client_email, key: key.private_key, scopes: [GMAIL_SCOPE], subject: address });
  return google.gmail({ version: 'v1', auth });
}

export async function testGoogle(companyId, address) {
  try {
    const gmail = await gmailFor(companyId, address);
    const { data } = await gmail.users.getProfile({ userId: 'me' });
    return { ok: true, messages: data.messagesTotal, address: data.emailAddress };
  } catch (e) { return { ok: false, error: friendly(e) }; }
}

async function syncGoogle(account, { limit = 500 } = {}) {
  const { simpleParser } = await import('mailparser');
  const gmail = await gmailFor(account.company_id, account.address);
  const cursor = account.sync_cursor || {};
  const after = cursor.after || Math.floor(Date.now() / 1000) - (Number(account.first_sync_days) || 90) * 86400;
  let pageToken; let seen = 0; let added = 0; let maxSec = after;
  do {
    const { data } = await gmail.users.messages.list({ userId: 'me', q: `after:${after}`, includeSpamTrash: true, maxResults: 100, pageToken });
    for (const m of data.messages || []) {
      if (seen >= limit) break;
      seen++;
      const { rows: [have] } = await pool.query(
        `SELECT id FROM mail_review_messages WHERE account_id = $1 AND provider_id = $2`, [account.id, m.id]);
      const { data: full } = await gmail.users.messages.get({ userId: 'me', id: m.id, format: have ? 'minimal' : 'raw' });
      const labels = full.labelIds || [];
      const sec = Math.floor(Number(full.internalDate || 0) / 1000);
      if (sec > maxSec) maxSec = sec;
      if (have) {   // already archived — just note if it has since gone to Trash
        if (labels.includes('TRASH')) await pool.query(`UPDATE mail_review_messages SET deleted_in_mailbox = true WHERE id = $1`, [have.id]);
        continue;
      }
      const p = await simpleParser(Buffer.from(String(full.raw || ''), 'base64url'));
      if (await storeMessage(account, p, {
        providerId: m.id, threadId: full.threadId, direction: labels.includes('SENT') ? 'sent' : 'received',
        deleted: labels.includes('TRASH'), date: full.internalDate ? new Date(Number(full.internalDate)) : null,
      })) added++;
    }
    pageToken = seen < limit ? data.nextPageToken : null;
  } while (pageToken);
  // One minute of overlap: Gmail's after: is to the second, and the unique key absorbs repeats.
  return { added, cursor: { after: Math.max(after, maxSec - 60) } };
}

/* ── IMAP fallback ────────────────────────────────────────────────────── */

async function imapClient(account) {
  const { ImapFlow } = await import('imapflow');
  return new ImapFlow({
    host: account.imap_host, port: Number(account.imap_port) || 993, secure: account.imap_secure !== false,
    auth: { user: account.username || account.address, pass: open(account.password_enc).p || '' },
    logger: false, socketTimeout: 60000, greetingTimeout: 20000,
  });
}

export async function testImap(account) {
  const c = await imapClient(account);
  try { await c.connect(); const b = await c.mailboxOpen('INBOX', { readOnly: true }); return { ok: true, messages: b.exists }; }
  catch (e) { return { ok: false, error: friendly(e) }; }
  finally { await c.logout().catch(() => {}); }
}

async function syncImap(account, { limit = 500 } = {}) {
  const { simpleParser } = await import('mailparser');
  const c = await imapClient(account);
  const cursor = { ...(account.sync_cursor || {}) };
  let added = 0;
  try {
    await c.connect();
    const list = await c.list();
    const sentPath = list.find(f => f.specialUse === '\\Sent')?.path
      || list.find(f => /^(\[gmail\]\/sent mail|sent items|sent|inbox\.sent)$/i.test(f.path))?.path;
    for (const [key, folder, direction] of [['inbox', 'INBOX', 'received'], ['sent', sentPath, 'sent']]) {
      if (!folder) continue;
      const box = await c.mailboxOpen(folder, { readOnly: true });
      const validity = box.uidValidity != null ? Number(box.uidValidity) : null;
      let last = cursor[key]?.validity === validity ? cursor[key]?.uid : null;
      const query = last ? { uid: `${last + 1}:*` } : { since: new Date(Date.now() - (Number(account.first_sync_days) || 90) * 86400000) };
      const uids = ((await c.search(query, { uid: true })) || []).filter(u => !last || u > last).sort((a, b) => a - b).slice(0, limit);
      for (const uid of uids) {
        const msg = await c.fetchOne(String(uid), { source: true }, { uid: true });
        if (msg?.source && await storeMessage(account, await simpleParser(msg.source), { providerId: `${key}:${validity}:${uid}`, direction })) added++;
        last = uid;
      }
      cursor[key] = { uid: last, validity };
    }
    return { added, cursor };
  } finally { await c.logout().catch(() => {}); }
}

/* ── Shared ───────────────────────────────────────────────────────────── */

export async function syncAccount(accountId) {
  const { rows: [a] } = await pool.query(`SELECT * FROM mail_review_accounts WHERE id = $1 AND deleted_at IS NULL`, [accountId]);
  if (!a) throw Object.assign(new Error('Address not found'), { statusCode: 404 });
  try {
    const r = a.method === 'imap' ? await syncImap(a) : await syncGoogle(a);
    await pool.query(
      `UPDATE mail_review_accounts SET sync_cursor = $1::jsonb, last_synced_at = NOW(), last_error = NULL, updated_at = NOW() WHERE id = $2`,
      [JSON.stringify(r.cursor), a.id]);
    return { ok: true, added: r.added };
  } catch (e) {
    const msg = friendly(e);
    await pool.query(`UPDATE mail_review_accounts SET last_error = $1, updated_at = NOW() WHERE id = $2`, [msg, a.id]).catch(() => {});
    return { ok: false, error: msg };
  }
}

export async function syncAllAccounts() {
  const { rows } = await pool.query(`SELECT id FROM mail_review_accounts WHERE is_active AND deleted_at IS NULL ORDER BY id`);
  const out = [];
  for (const r of rows) out.push({ id: r.id, ...(await syncAccount(r.id)) });
  return out;
}
