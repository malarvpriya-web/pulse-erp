/**
 * sharedMailbox.service.js — reading the company's shared addresses (8 Dec 26).
 *
 * Owner: "company addresses only — info@, sales@, enquiry@ — never personal
 * mail". Each crm_shared_mailboxes row is read over IMAP every few minutes
 * (jobs/crmSharedMailbox.cron.js) or on "Check now". Every new message is
 * stored once in crm_emails (direction 'inbound', status 'received') and FILED:
 *
 *   1. a reply to an e-mail Pulse sent (In-Reply-To / References match a
 *      stored message id) → filed on the same enquiry / deal / contact / customer;
 *   2. otherwise by the sender's address: a contact → that contact and customer;
 *      an enquiry → that enquiry (and its customer); a customer's own e-mail;
 *   3. otherwise, mailbox setting "new senders":
 *        'enquiry' → a New enquiry is created (source E-mail) and the mail filed on it;
 *        'review'  → waits in CRM Email → To review, where someone files it,
 *                    turns it into an enquiry, or ignores it.
 *   Auto-replies, bounces and bulk mail never create an enquiry.
 *
 * A filed e-mail also writes an 'email' activity, so it shows on the record's
 * trail and on Customer 360 — the same rule as e-mails sent from CRM.
 * The reader stops where it left off (last_uid / uid_validity) and the unique
 * key (mailbox_id, message_id) stops a message being stored twice.
 */
import pool from '../../../config/db.js';
import { encrypt, decrypt } from '../../integrations/integrationConfig.js';
import { logEmailActivity } from './crmEmail.service.js';

const FREE_MAIL = new Set(['gmail.com', 'yahoo.com', 'yahoo.co.in', 'outlook.com', 'hotmail.com', 'live.com',
  'rediffmail.com', 'icloud.com', 'aol.com', 'protonmail.com', 'zoho.com', 'ymail.com']);

export const sealPassword = (plain) => (plain ? encrypt({ p: String(plain) }) : null);
export const openPassword = (enc) => decrypt(enc)?.p || '';

const norm = (a) => String(a || '').trim().toLowerCase();
const ids = (v) => String(v || '').match(/<[^>]+>/g) || (v ? [String(v).trim()] : []);

/** A message nobody should turn into an enquiry. */
export function isAutomatic(msg) {
  const h = msg.headers || {};
  const get = (k) => String(h[k] ?? h[k.toLowerCase()] ?? '').toLowerCase();
  const from = norm(msg.from?.address);
  return /^(mailer-daemon|postmaster|no-?reply|donotreply|bounce)/.test(from)
    || (get('auto-submitted') && get('auto-submitted') !== 'no')
    || /bulk|junk|list/.test(get('precedence'))
    || !!get('list-unsubscribe')
    || /^(auto(matic)? ?reply|out of office|undeliverable|delivery status notification)/i.test(String(msg.subject || ''));
}

/** Company name for a new enquiry: the sender's domain unless it is a free-mail one. */
export function companyFromSender(from) {
  const addr = norm(from?.address);
  const domain = addr.split('@')[1] || '';
  if (domain && !FREE_MAIL.has(domain)) {
    const base = domain.split('.').slice(0, -1).join('.') || domain;
    const core = base.replace(/^(mail|email|www)\./, '').split('.').pop();
    return core.charAt(0).toUpperCase() + core.slice(1);
  }
  return (from?.name || addr.split('@')[0] || 'Unknown sender').trim();
}

/** Work out which records a message belongs to. Pure lookups — writes nothing. */
export async function matchRecords(db, companyId, msg) {
  // 1. thread
  const refs = [...ids(msg.inReplyTo), ...ids(msg.references)].slice(0, 20);
  if (refs.length) {
    const { rows: [t] } = await db.query(
      `SELECT lead_id, opportunity_id, contact_id, crm_account_id FROM crm_emails
        WHERE company_id = $1 AND message_id = ANY($2::text[])
          AND (lead_id IS NOT NULL OR opportunity_id IS NOT NULL OR contact_id IS NOT NULL OR crm_account_id IS NOT NULL)
        ORDER BY id DESC LIMIT 1`, [companyId, refs]);
    if (t) return { ...t, how: 'reply' };
  }
  const from = norm(msg.from?.address);
  if (!from) return null;
  // 2a. contact
  const { rows: [c] } = await db.query(
    `SELECT c.id, c.account_id FROM contacts c LEFT JOIN accounts a ON a.id = c.account_id
      WHERE LOWER(c.email) = $2 AND c.deleted_at IS NULL AND (c.company_id = $1 OR a.company_id = $1)
      ORDER BY c.is_primary DESC NULLS LAST, c.id LIMIT 1`, [companyId, from]);
  // the contact's latest open deal, if any
  if (c) {
    const { rows: [o] } = c.account_id ? await db.query(
      `SELECT id, lead_id FROM opportunities WHERE account_id = $1 AND deleted_at IS NULL
          AND LOWER(stage) NOT IN ('won','lost') ORDER BY updated_at DESC NULLS LAST LIMIT 1`, [c.account_id]) : { rows: [] };
    return { contact_id: c.id, crm_account_id: c.account_id, opportunity_id: o?.id ?? null, lead_id: o?.lead_id ?? null, how: 'contact' };
  }
  // 2b. enquiry
  const { rows: [l] } = await db.query(
    `SELECT id, account_id FROM leads WHERE company_id = $1 AND deleted_at IS NULL AND LOWER(email) = $2
      ORDER BY (status <> 'Converted') DESC, created_at DESC LIMIT 1`, [companyId, from]);
  if (l) {
    const { rows: [o] } = await db.query(
      `SELECT id FROM opportunities WHERE lead_id = $1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`, [l.id]);
    return { lead_id: l.id, crm_account_id: l.account_id, opportunity_id: o?.id ?? null, contact_id: null, how: 'enquiry' };
  }
  // 2c. the customer's own address
  const { rows: [a] } = await db.query(
    `SELECT a.id FROM accounts a LEFT JOIN parties p ON p.id = a.party_id
      WHERE a.company_id = $1 AND a.deleted_at IS NULL AND (LOWER(a.email) = $2 OR LOWER(p.email) = $2) LIMIT 1`, [companyId, from]);
  if (a) return { crm_account_id: a.id, lead_id: null, opportunity_id: null, contact_id: null, how: 'customer' };
  return null;
}

/** Create a New enquiry from an e-mail (auto, or "Make enquiry" in To review). */
export async function enquiryFromEmail(db, companyId, email, { createdBy = null } = {}) {
  const { default: leadsRepository } = await import('../repositories/leads.repository.js');
  const from = { address: email.from_email, name: email.from_name };
  const lead = await leadsRepository.create({
    company_id: companyId,
    company_name: companyFromSender(from),
    contact_person: email.from_name || null,
    email: email.from_email || null,
    lead_source: 'Email',
    status: 'New',
    notes: `From the shared mailbox: ${email.subject || '(no subject)'}`.slice(0, 1000),
    created_by: createdBy,
  }, db);
  return lead;
}

/**
 * Store and file one parsed message. Returns { stored, review_status } or
 * { stored:false } when the message was already stored.
 */
export async function fileIncoming(mailbox, msg) {
  const companyId = mailbox.company_id;
  const messageId = msg.messageId || null;
  if (messageId) {
    const { rows: [dup] } = await pool.query(
      `SELECT id FROM crm_emails WHERE mailbox_id = $1 AND message_id = $2`, [mailbox.id, messageId]);
    if (dup) return { stored: false };
  }
  // Our own copy (sent from this address) is not an incoming e-mail.
  if (norm(msg.from?.address) === norm(mailbox.address)) return { stored: false, skipped: 'own' };

  const match = await matchRecords(pool, companyId, msg);
  const auto = isAutomatic(msg);
  let review = match ? 'filed' : 'to_review';
  const html = msg.html || (msg.text ? String(msg.text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>') : '');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [row] } = await client.query(
      `INSERT INTO crm_emails
         (company_id, mailbox_id, direction, status, is_draft, review_status, message_id, in_reply_to,
          from_email, from_name, to_emails, cc_emails, subject, body_html, body_text, received_at, created_at, is_read,
          lead_id, opportunity_id, contact_id, crm_account_id)
       VALUES ($1,$2,'inbound','received',false,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,COALESCE($13::timestamptz, NOW()),NOW(),false,
               $14,$15,$16,$17)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [companyId, mailbox.id, review, messageId, msg.inReplyTo || null,
       norm(msg.from?.address) || null, (msg.from?.name || '').slice(0, 200) || null,
       JSON.stringify((msg.to || []).map(norm).filter(Boolean)), JSON.stringify((msg.cc || []).map(norm).filter(Boolean)),
       String(msg.subject || '').slice(0, 2000) || '(no subject)', html, msg.text || null, msg.date || null,
       match?.lead_id ?? null, match?.opportunity_id ?? null, match?.contact_id ?? null, match?.crm_account_id ?? null]);
    if (!row) { await client.query('ROLLBACK'); return { stored: false }; }

    if (!match && !auto && mailbox.new_sender_action === 'enquiry') {
      const lead = await enquiryFromEmail(client, companyId, row);
      const { rows: [u] } = await client.query(
        `UPDATE crm_emails SET lead_id = $1, review_status = 'enquiry_created' WHERE id = $2 RETURNING *`, [lead.id, row.id]);
      Object.assign(row, u);
      review = 'enquiry_created';
    }
    if (review !== 'to_review') await logEmailActivity(client, row);
    await client.query('COMMIT');
    return { stored: true, review_status: review, id: row.id };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

function friendly(err) {
  const m = String(err?.responseText || err?.message || err || '');
  if (/ENOTFOUND|EAI_AGAIN/.test(m)) return 'Mail server not found — check the IMAP server name';
  if (/ECONNREFUSED|ETIMEDOUT|timeout/i.test(m)) return 'Could not reach the mail server — check the server name, port and SSL setting';
  if (/AUTHENTICATIONFAILED|Invalid credentials|LOGIN failed|authentication/i.test(m)) return 'The mail server refused the login — check the username and password (an app password may be needed)';
  if (/certificate|self.signed/i.test(m)) return 'The mail server’s security certificate was refused';
  return m.slice(0, 300) || 'Could not read the mailbox';
}

async function client(mailbox, password) {
  const { ImapFlow } = await import('imapflow');
  return new ImapFlow({
    host: mailbox.imap_host, port: Number(mailbox.imap_port) || 993, secure: mailbox.imap_secure !== false,
    auth: { user: mailbox.username, pass: password }, logger: false,
    socketTimeout: 60000, greetingTimeout: 20000,
  });
}

/** "Test connection" in Settings — logs in, opens the folder, logs out. */
export async function testConnection(mailbox, password) {
  const c = await client(mailbox, password);
  try {
    await c.connect();
    const box = await c.mailboxOpen(mailbox.folder || 'INBOX', { readOnly: true });
    return { ok: true, messages: box.exists };
  } catch (e) { return { ok: false, error: friendly(e) }; }
  finally { await c.logout().catch(() => {}); }
}

/**
 * Store one message from the mailbox's SENT folder — an e-mail the team sent
 * AS this address from Outlook / Gmail (8 Dec 26). Kept only when it concerns
 * a customer: a reply in a customer thread, or sent to a known contact /
 * enquiry / customer. A copy of an e-mail Pulse itself sent (same Message-ID)
 * is not stored again.
 */
export async function fileOutgoing(mailbox, msg) {
  const companyId = mailbox.company_id;
  const messageId = msg.messageId || null;
  if (messageId) {
    const { rows: [dup] } = await pool.query(
      `SELECT id FROM crm_emails WHERE company_id = $1 AND message_id = $2 LIMIT 1`, [companyId, messageId]);
    if (dup) return { stored: false, skipped: 'duplicate' };
  }
  const recipients = [...(msg.to || []), ...(msg.cc || [])].map(norm).filter(Boolean);
  let match = await matchRecords(pool, companyId, { inReplyTo: msg.inReplyTo, references: msg.references, from: {} });
  for (const r of recipients) {
    if (match) break;
    match = await matchRecords(pool, companyId, { from: { address: r } });
  }
  if (!match) return { stored: false, skipped: 'not a customer' };
  const html = msg.html || (msg.text ? String(msg.text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>') : '');
  const { rows: [row] } = await pool.query(
    `INSERT INTO crm_emails
       (company_id, mailbox_id, direction, status, is_draft, review_status, message_id, in_reply_to,
        from_email, from_name, to_emails, cc_emails, subject, body_html, body_text, sent_at, created_at, is_read,
        lead_id, opportunity_id, contact_id, crm_account_id)
     VALUES ($1,$2,'outbound','sent',false,'filed',$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,COALESCE($12::timestamptz, NOW()),NOW(),true,
             $13,$14,$15,$16)
     ON CONFLICT DO NOTHING
     RETURNING *`,
    [companyId, mailbox.id, messageId, msg.inReplyTo || null,
     norm(msg.from?.address) || norm(mailbox.address), (msg.from?.name || '').slice(0, 200) || null,
     JSON.stringify((msg.to || []).map(norm).filter(Boolean)), JSON.stringify((msg.cc || []).map(norm).filter(Boolean)),
     String(msg.subject || '').slice(0, 2000) || '(no subject)', html, msg.text || null, msg.date || null,
     match.lead_id ?? null, match.opportunity_id ?? null, match.contact_id ?? null, match.crm_account_id ?? null]);
  if (!row) return { stored: false };
  await logEmailActivity(pool, row).catch(() => {});
  return { stored: true, review_status: 'filed', id: row.id };
}

const parsed = async (simpleParser, source) => {
  const p = await simpleParser(source);
  const headers = {};
  for (const [k, v] of p.headers || []) headers[k] = typeof v === 'string' ? v : (v?.value ?? v?.text ?? '');
  return {
    messageId: p.messageId, inReplyTo: p.inReplyTo,
    references: Array.isArray(p.references) ? p.references.join(' ') : p.references,
    from: p.from?.value?.[0] || {}, to: (p.to?.value || []).map(x => x.address), cc: (p.cc?.value || []).map(x => x.address),
    subject: p.subject, html: p.html || null, text: p.text || null, date: p.date || null, headers,
  };
};

/** Read one folder from where it stopped. Returns the new position. */
async function readFolder(c, mb, folder, from, limit, onMessage) {
  const { simpleParser } = await import('mailparser');
  const box = await c.mailboxOpen(folder, { readOnly: true });
  const validity = box.uidValidity != null ? Number(box.uidValidity) : null;
  let lastUid = from.lastUid;
  if (validity != null && from.validity != null && Number(from.validity) !== validity) lastUid = null; // folder rebuilt — start over by date
  const query = lastUid
    ? { uid: `${lastUid + 1}:*` }
    : { since: new Date(Date.now() - (Number(mb.first_sync_days) || 30) * 86400000) };
  let uids = (await c.search(query, { uid: true })) || [];
  uids = uids.filter(u => !lastUid || u > lastUid).sort((a, b) => a - b).slice(0, limit);
  for (const uid of uids) {
    const msg = await c.fetchOne(String(uid), { source: true }, { uid: true });
    if (msg?.source) await onMessage(await parsed(simpleParser, msg.source));
    lastUid = uid;
  }
  return { lastUid, validity };
}

/** The Sent folder: the one set on the mailbox, else the one the server marks \Sent. */
async function findSentFolder(c, mb) {
  if (mb.sent_folder) return mb.sent_folder;
  const list = await c.list();
  const special = list.find(f => f.specialUse === '\\Sent');
  if (special) return special.path;
  const byName = list.find(f => /^(\[gmail\]\/sent mail|sent items|sent|inbox\.sent|sent messages)$/i.test(f.path));
  return byName?.path || null;
}

/** Read one mailbox — Inbox, then (if on) the Sent folder. At most `limit` messages each per run. */
export async function syncMailbox(mailboxId, { limit = 200 } = {}) {
  const { rows: [mb] } = await pool.query(
    `SELECT * FROM crm_shared_mailboxes WHERE id = $1 AND deleted_at IS NULL`, [mailboxId]);
  if (!mb) throw Object.assign(new Error('Mailbox not found'), { statusCode: 404 });
  const password = openPassword(mb.password_enc);
  if (!password) {
    await pool.query(`UPDATE crm_shared_mailboxes SET last_error = 'No password saved', updated_at = NOW() WHERE id = $1`, [mb.id]);
    return { ok: false, error: 'No password saved' };
  }
  const c = await client(mb, password);
  const out = { ok: true, read: 0, filed: 0, enquiries: 0, review: 0, sent: 0 };
  let inbox = { lastUid: mb.last_uid ? Number(mb.last_uid) : null, validity: mb.uid_validity };
  let sent = { lastUid: mb.sent_last_uid ? Number(mb.sent_last_uid) : null, validity: mb.sent_uid_validity };
  try {
    await c.connect();
    inbox = await readFolder(c, mb, mb.folder || 'INBOX', inbox, limit, async (m) => {
      const r = await fileIncoming(mb, m);
      if (!r.stored) return;
      out.read++;
      if (r.review_status === 'filed') out.filed++;
      else if (r.review_status === 'enquiry_created') out.enquiries++;
      else out.review++;
    });
    if (mb.read_sent) {
      const folder = await findSentFolder(c, mb);
      if (folder) {
        sent = await readFolder(c, mb, folder, sent, limit, async (m) => {
          const r = await fileOutgoing(mb, m);
          if (r.stored) out.sent++;
        });
        out.sent_folder = folder;
      } else out.sent_note = 'No Sent folder found — set its name on the mailbox';
    }
    await pool.query(
      `UPDATE crm_shared_mailboxes SET last_uid = $1, uid_validity = $2, sent_last_uid = $3, sent_uid_validity = $4,
              last_synced_at = NOW(), last_error = $5, messages_read = messages_read + $6, sent_read = sent_read + $7,
              updated_at = NOW() WHERE id = $8`,
      [inbox.lastUid, inbox.validity, sent.lastUid, sent.validity, out.sent_note || null, out.read, out.sent, mb.id]);
    return out;
  } catch (e) {
    const msg = friendly(e);
    await pool.query(
      `UPDATE crm_shared_mailboxes SET last_error = $1, last_uid = COALESCE($2, last_uid), sent_last_uid = COALESCE($3, sent_last_uid),
              updated_at = NOW() WHERE id = $4`,
      [msg, inbox.lastUid, sent.lastUid, mb.id]).catch(() => {});
    return { ...out, ok: false, error: msg };
  } finally { await c.logout().catch(() => {}); }
}

/** Every active mailbox, one after another (cron). */
export async function syncAllMailboxes() {
  const { rows } = await pool.query(`SELECT id FROM crm_shared_mailboxes WHERE is_active AND deleted_at IS NULL ORDER BY id`);
  const res = [];
  for (const r of rows) res.push({ id: r.id, ...(await syncMailbox(r.id).catch(e => ({ ok: false, error: e.message }))) });
  return res;
}

export { sharedReplyTo as replyToAddress } from './crmEmail.service.js';
