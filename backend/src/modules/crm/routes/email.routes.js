// backend/src/modules/crm/routes/email.routes.js
import express from 'express';
import pool from '../../../config/db.js';
import { requirePermission } from '../../../middlewares/auth.middleware.js';
import { companyOf } from '../../../shared/scope.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { mailServerFor, sendSavedEmail, logEmailActivity } from '../services/crmEmail.service.js';
import { sealPassword, openPassword, testConnection, syncMailbox, enquiryFromEmail } from '../services/sharedMailbox.service.js';

const router = express.Router();

// ─── CRM Email (8 Dec 26) ───────────────────────────────────────────────────────
// CRM Email = writing to a customer from the record, filed on that record's
// trail. It sends through the COMPANY mail server (Settings → Integrations →
// SMTP) — see services/crmEmail.service.js for why personal mailboxes went.
const EMAIL_STATUSES = ['draft', 'scheduled', 'sent', 'failed', 'received'];
const bad = (msg, code = 400) => Object.assign(new Error(msg), { statusCode: code });
const fail = (res, err) => res.status(err.statusCode || 500).json({ success: false, error: err.message, message: err.message });
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const list = v => (Array.isArray(v) ? v : String(v || '').split(/[,;]/)).map(s => String(s).trim()).filter(Boolean);

/** The records an e-mail is filed on — checked against the company — and its customer. */
async function emailLinks(companyId, b) {
  const pick = async (sql, id, label) => {
    if (id === undefined || id === null || id === '') return null;
    const { rows } = await pool.query(sql, [id, companyId]);
    if (!rows[0]) throw bad(`${label} not found`);
    return rows[0];
  };
  const lead = await pick(`SELECT id, account_id FROM leads WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, b.lead_id, 'Enquiry');
  const opp  = await pick(`SELECT id, account_id, lead_id FROM opportunities WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, b.opportunity_id, 'Opportunity');
  const con  = await pick(`SELECT c.id, c.account_id FROM contacts c LEFT JOIN accounts a ON a.id = c.account_id
                            WHERE c.id=$1 AND c.deleted_at IS NULL AND ($2::int IS NULL OR c.company_id=$2 OR a.company_id=$2)`, b.contact_id, 'Contact');
  const acc  = await pick(`SELECT id FROM accounts WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, b.account_id, 'Customer');
  return {
    lead_id: lead?.id ?? opp?.lead_id ?? null,
    opportunity_id: opp?.id ?? null,
    contact_id: con?.id ?? null,
    crm_account_id: acc?.id ?? opp?.account_id ?? con?.account_id ?? lead?.account_id ?? null,
  };
}

const EMAIL_SELECT = `
  SELECT e.id, e.direction, e.status, e.subject, e.body_html, e.body_text, e.from_email, e.to_emails, e.cc_emails,
         e.sent_at, e.received_at, e.scheduled_at, e.created_at, e.opened_at, e.send_error, e.is_read,
         e.lead_id, e.opportunity_id, e.contact_id, e.crm_account_id, e.sent_by,
         e.mailbox_id, e.review_status, e.from_name, mb.address AS mailbox_address,
         l.company_name AS lead_name, l.iem_no, o.opportunity_name,
         NULLIF(TRIM(CONCAT_WS(' ', c.first_name, c.last_name)), '') AS contact_name,
         a.name AS account_name, a.party_id, su.name AS sent_by_name
    FROM crm_emails e
    LEFT JOIN leads         l  ON l.id = e.lead_id
    LEFT JOIN opportunities o  ON o.id = e.opportunity_id
    LEFT JOIN contacts      c  ON c.id = e.contact_id
    LEFT JOIN accounts      a  ON a.id = e.crm_account_id
    LEFT JOIN users         su ON su.id = e.sent_by
    LEFT JOIN crm_shared_mailboxes mb ON mb.id = e.mailbox_id`;

// Personal mailboxes are retired — say so instead of pretending.
router.get('/email-accounts', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const cfg = await mailServerFor(companyOf(req));
    res.json({ success: true, data: [], company_mail: { configured: !!cfg, from: cfg ? (cfg.SMTP_FROM || cfg.SMTP_USER) : null } });
  } catch (err) { fail(res, err); }
});
const MAILBOX_GONE = (req, res) => res.status(410).json({
  success: false, code: 'USE_COMPANY_MAIL',
  error: 'Personal mailboxes are no longer used. CRM e-mails go out through the company mail server (Settings → Integrations → SMTP).',
});
router.post('/email-accounts/connect-smtp', requirePermission('crm', 'add'), MAILBOX_GONE);
router.post('/email-accounts/:id/sync', requirePermission('crm', 'edit'), MAILBOX_GONE);
router.delete('/email-accounts/:id', requirePermission('crm', 'delete'), MAILBOX_GONE);

// GET /emails?folder=sent|drafts|scheduled|failed|received|all&search=&lead_id=&opportunity_id=&contact_id=&account_id=&from=&to=&page=&per_page=
router.get('/emails', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const q = req.query;
    const where = ['($1::int IS NULL OR e.company_id = $1)'];
    const params = [companyId];
    const add = (sql, v) => { params.push(v); where.push(sql.split('?').join(`$${params.length}`)); };
    const folder = String(q.folder || 'all');
    const map = { sent: 'sent', drafts: 'draft', scheduled: 'scheduled', failed: 'failed', received: 'received' };
    if (map[folder]) add('e.status = ?', map[folder]);
    if (folder === 'review') where.push("e.review_status = 'to_review'");
    if (folder === 'received') where.push("COALESCE(e.review_status, 'filed') <> 'ignored'");
    if (q.mailbox_id) add('e.mailbox_id = ?::int', q.mailbox_id);
    if (q.direction)      add('e.direction = ?', q.direction);
    if (q.lead_id)        add('e.lead_id = ?::int', q.lead_id);
    if (q.opportunity_id) add('e.opportunity_id = ?::int', q.opportunity_id);
    if (q.contact_id)     add('e.contact_id = ?::int', q.contact_id);
    if (q.account_id)     add('e.crm_account_id = ?::int', q.account_id);
    if (q.from)           add('COALESCE(e.sent_at, e.received_at, e.scheduled_at, e.created_at) >= ?::date', q.from);
    if (q.to)             add(`COALESCE(e.sent_at, e.received_at, e.scheduled_at, e.created_at) < (?::date + INTERVAL '1 day')`, q.to);
    if (q.search)         add(`(e.subject ILIKE ? OR e.to_emails::text ILIKE ? OR e.from_email ILIKE ? OR l.company_name ILIKE ? OR o.opportunity_name ILIKE ? OR a.name ILIKE ?)`, `%${q.search}%`);
    const per = Math.min(Math.max(parseInt(q.per_page, 10) || 50, 1), 200);
    const page = Math.max(parseInt(q.page, 10) || 1, 1);
    const { rows } = await pool.query(
      `${EMAIL_SELECT.replace('SELECT e.id,', 'SELECT COUNT(*) OVER() AS total_count, e.id,')}
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(e.sent_at, e.received_at, e.scheduled_at, e.created_at) DESC NULLS LAST, e.id DESC
        LIMIT ${per} OFFSET ${(page - 1) * per}`, params);
    const total = rows[0] ? Number(rows[0].total_count) : 0;
    rows.forEach(r => delete r.total_count);
    const { rows: counts } = await pool.query(
      `SELECT status, COUNT(*)::int AS n FROM crm_emails WHERE ($1::int IS NULL OR company_id = $1) GROUP BY status
       UNION ALL SELECT 'review', COUNT(*)::int FROM crm_emails WHERE ($1::int IS NULL OR company_id = $1) AND review_status = 'to_review'`, [companyId]);
    const cfg = await mailServerFor(companyId);
    res.json({
      success: true, data: rows, total, page, per_page: per,
      counts: Object.fromEntries(counts.map(c => [c.status, c.n])),
      company_mail: { configured: !!cfg, from: cfg ? (cfg.SMTP_FROM || cfg.SMTP_USER) : null },
    });
  } catch (err) { fail(res, err); }
});

// GET /emails/recipients?search= — people with an e-mail to write to:
// enquiries, contacts and opportunities (through their enquiry / contact).
router.get('/emails/recipients', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const s = `%${String(req.query.search || '').trim()}%`;
    const { rows } = await pool.query(
      `SELECT * FROM (
         SELECT 'lead' AS kind, l.id, COALESCE(l.iem_no || ' · ', '') || l.company_name AS label,
                l.contact_person AS person, l.email, l.account_id, NULL::int AS lead_id
           FROM leads l
          WHERE l.deleted_at IS NULL AND ($1::int IS NULL OR l.company_id = $1)
            AND (l.company_name ILIKE $2 OR l.contact_person ILIKE $2 OR l.email ILIKE $2 OR l.iem_no ILIKE $2)
         UNION ALL
         SELECT 'contact', c.id, a.name, NULLIF(TRIM(CONCAT_WS(' ', c.first_name, c.last_name)), ''), c.email, c.account_id, NULL
           FROM contacts c LEFT JOIN accounts a ON a.id = c.account_id
          WHERE c.deleted_at IS NULL AND ($1::int IS NULL OR c.company_id = $1 OR a.company_id = $1)
            AND (c.first_name ILIKE $2 OR c.last_name ILIKE $2 OR c.email ILIKE $2 OR a.name ILIKE $2)
         UNION ALL
         SELECT 'opportunity', o.id, o.opportunity_name || COALESCE(' · ' || a.name, ''), l.contact_person,
                COALESCE((SELECT c2.email FROM contacts c2 WHERE c2.account_id = o.account_id AND c2.deleted_at IS NULL
                           ORDER BY c2.is_primary DESC NULLS LAST, c2.id LIMIT 1), l.email),
                o.account_id, o.lead_id
           FROM opportunities o
           LEFT JOIN accounts a ON a.id = o.account_id
           LEFT JOIN leads    l ON l.id = o.lead_id
          WHERE o.deleted_at IS NULL AND ($1::int IS NULL OR o.company_id = $1)
            AND (o.opportunity_name ILIKE $2 OR a.name ILIKE $2)
       ) x ORDER BY kind, label LIMIT 60`, [companyId, s]);
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, err); }
});

/**
 * POST /emails — write an e-mail. body.action:
 *   'send'      send now (default)
 *   'draft'     keep as a draft
 *   'schedule'  send at body.scheduled_at (sent by the CRM e-mail cron)
 * body.id = an existing draft / scheduled / failed e-mail to update instead.
 * Answers with the row; status 'failed' + send_error when the mail server
 * refused or is not set up — the screen shows that, never a fake "Sent".
 */
async function saveEmail(req, res, forcedAction) {
  try {
    const companyId = companyOf(req);
    const userId = req.user?.userId ?? req.user?.id ?? null;
    const b = req.body || {};
    const action = forcedAction || b.action || 'send';
    if (!['send', 'draft', 'schedule'].includes(action)) throw bad('Unknown action');
    const to = list(b.to_emails ?? b.to);
    const cc = list(b.cc_emails ?? b.cc);
    const badAddr = [...to, ...cc].find(x => !EMAIL_RE.test(x));
    if (badAddr) throw bad(`"${badAddr}" is not an e-mail address`);
    if (action !== 'draft' && !to.length) throw bad('Add at least one recipient');
    if (action !== 'draft' && !String(b.subject || '').trim()) throw bad('Subject is required');
    let scheduledAt = null;
    if (action === 'schedule') {
      scheduledAt = b.scheduled_at ? new Date(b.scheduled_at) : null;
      if (!scheduledAt || Number.isNaN(scheduledAt.getTime())) throw bad('Choose when to send it');
      if (scheduledAt.getTime() < Date.now() - 60000) throw bad('The send time is in the past');
    }
    const links = await emailLinks(companyId, b);
    const html = b.body_html ?? b.body ?? '';
    const text = String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const status = action === 'schedule' ? 'scheduled' : 'draft';

    let row;
    if (b.id) {
      const { rows: [cur] } = await pool.query(
        `SELECT * FROM crm_emails WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [b.id, companyId]);
      if (!cur) throw bad('E-mail not found', 404);
      if (!['draft', 'scheduled', 'failed'].includes(cur.status)) throw bad('A sent or received e-mail cannot be changed', 409);
      ({ rows: [row] } = await pool.query(
        `UPDATE crm_emails SET to_emails=$1::jsonb, cc_emails=$2::jsonb, subject=$3, body_html=$4, body_text=$5,
                lead_id=$6, opportunity_id=$7, contact_id=$8, crm_account_id=$9,
                status=$10, is_draft=$11, scheduled_at=$12, send_error=NULL, sent_by=$13
          WHERE id=$14 RETURNING *`,
        [JSON.stringify(to), JSON.stringify(cc), b.subject || null, html, text,
         links.lead_id, links.opportunity_id, links.contact_id, links.crm_account_id,
         status, status === 'draft', scheduledAt, userId, cur.id]));
    } else {
      ({ rows: [row] } = await pool.query(
        `INSERT INTO crm_emails
           (company_id, direction, to_emails, cc_emails, subject, body_html, body_text,
            lead_id, opportunity_id, contact_id, crm_account_id, status, is_draft, scheduled_at, sent_by, created_at)
         VALUES ($1,'outbound',$2::jsonb,$3::jsonb,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW()) RETURNING *`,
        [companyId, JSON.stringify(to), JSON.stringify(cc), b.subject || null, html, text,
         links.lead_id, links.opportunity_id, links.contact_id, links.crm_account_id,
         status, status === 'draft', scheduledAt, userId]));
    }

    let tracking;
    if (action === 'send') {
      const t = await buildTrackedHtml(html, row.id, companyId);
      tracking = t.tracking;
      if (t.html !== html) await pool.query(`UPDATE crm_emails SET body_html = $1 WHERE id = $2`, [t.html, row.id]);
      row = await sendSavedEmail(row.id, { replyTo: req.user?.email || null, employeeId: req.user?.employee_id ?? null, userId });
    }
    const { rows: [out] } = await pool.query(`${EMAIL_SELECT} WHERE e.id = $1`, [row.id]);
    res.status(b.id ? 200 : 201).json({ success: true, data: out, open_tracking: tracking, send_error: out.send_error || undefined });
  } catch (err) { fail(res, err); }
}
router.post('/emails', requirePermission('crm', 'add'), (req, res) => saveEmail(req, res));
router.post('/emails/send', requirePermission('crm', 'add'), (req, res) => saveEmail(req, res, 'send'));

// Send a draft / failed / scheduled e-mail now.
router.post('/emails/:id/send', requirePermission('crm', 'add'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { rows: [cur] } = await pool.query(
      `SELECT * FROM crm_emails WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [req.params.id, companyId]);
    if (!cur) throw bad('E-mail not found', 404);
    if (!['draft', 'scheduled', 'failed'].includes(cur.status)) throw bad('This e-mail was already sent', 409);
    if (!list(cur.to_emails).length || !String(cur.subject || '').trim()) throw bad('Add a recipient and a subject first');
    await sendSavedEmail(cur.id, { replyTo: req.user?.email || null, employeeId: req.user?.employee_id ?? null, userId: req.user?.userId ?? req.user?.id });
    const { rows: [out] } = await pool.query(`${EMAIL_SELECT} WHERE e.id = $1`, [cur.id]);
    res.json({ success: true, data: out, send_error: out.send_error || undefined });
  } catch (err) { fail(res, err); }
});

// Log a reply the customer sent to someone's own mailbox, so it is on the record too.
router.post('/emails/log-received', requirePermission('crm', 'add'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const b = req.body || {};
    if (!String(b.subject || '').trim()) throw bad('Subject is required');
    const from = String(b.from_email || '').trim();
    if (from && !EMAIL_RE.test(from)) throw bad(`"${from}" is not an e-mail address`);
    const links = await emailLinks(companyId, b);
    if (!links.lead_id && !links.opportunity_id && !links.contact_id && !links.crm_account_id) {
      throw bad('Choose the enquiry, opportunity, contact or customer this e-mail belongs to');
    }
    const html = b.body_html ?? b.body ?? '';
    const { rows: [row] } = await pool.query(
      `INSERT INTO crm_emails
         (company_id, direction, from_email, to_emails, subject, body_html, body_text,
          lead_id, opportunity_id, contact_id, crm_account_id, status, is_draft, received_at, sent_by, created_at, is_read)
       VALUES ($1,'inbound',$2,'[]'::jsonb,$3,$4,$5,$6,$7,$8,$9,'received',false,COALESCE($10::timestamptz, NOW()),$11,NOW(),true)
       RETURNING *`,
      [companyId, from || null, b.subject, html, String(html).replace(/<[^>]+>/g, ' ').trim(),
       links.lead_id, links.opportunity_id, links.contact_id, links.crm_account_id, b.received_at || null,
       req.user?.userId ?? req.user?.id ?? null]);
    await logEmailActivity(pool, row, { employeeId: req.user?.employee_id ?? null, userId: req.user?.userId ?? req.user?.id });
    const { rows: [out] } = await pool.query(`${EMAIL_SELECT} WHERE e.id = $1`, [row.id]);
    res.status(201).json({ success: true, data: out });
  } catch (err) { fail(res, err); }
});

router.post('/emails/:id/cancel-schedule', requirePermission('crm', 'edit'), async (req, res) => {
  try {
    const { rows: [r] } = await pool.query(
      `UPDATE crm_emails SET status = 'draft', is_draft = true, scheduled_at = NULL
        WHERE id = $1 AND status = 'scheduled' AND ($2::int IS NULL OR company_id = $2) RETURNING id`,
      [req.params.id, companyOf(req)]);
    if (!r) throw bad('Not a scheduled e-mail', 409);
    res.json({ success: true });
  } catch (err) { fail(res, err); }
});

// Delete — drafts, scheduled and failed only; sent and received stay on record.
router.delete('/emails/:id', requirePermission('crm', 'delete'), async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM crm_emails WHERE id = $1 AND status IN ('draft','scheduled','failed') AND ($2::int IS NULL OR company_id = $2)`,
      [req.params.id, companyOf(req)]);
    if (!rowCount) throw bad('Only a draft, scheduled or failed e-mail can be deleted', 409);
    res.json({ success: true });
  } catch (err) { fail(res, err); }
});

// ─── Shared mailboxes (8 Dec 26) ────────────────────────────────────────────────
// Company addresses only (info@, sales@, enquiry@). Set up in CRM Settings →
// Shared mailboxes; read every few minutes by jobs/crmSharedMailbox.cron.js.
const MB_PUBLIC = `id, company_id, address, label, purpose, new_sender_action, is_reply_to, imap_host, imap_port,
  imap_secure, username, folder, first_sync_days, is_active, last_synced_at, last_error, messages_read,
  read_sent, sent_folder, sent_read,
  (password_enc IS NOT NULL) AS has_password, created_at, updated_at`;

function mailboxFields(b, { creating }) {
  const out = {};
  const s = (k, max) => { if (b[k] !== undefined) out[k] = String(b[k] ?? '').trim().slice(0, max); };
  s('address', 254); s('label', 80); s('imap_host', 253); s('username', 254); s('folder', 120); s('sent_folder', 120);
  if (out.sent_folder === '') out.sent_folder = null;   // blank = find the Sent folder automatically
  if (out.address !== undefined && !EMAIL_RE.test(out.address)) throw bad('Enter the full company address, e.g. sales@manifest.in');
  if (creating) {
    if (!out.address) throw bad('Address is required');
    if (!out.imap_host) throw bad('IMAP server is required (from your e-mail provider, e.g. imap.gmail.com or outlook.office365.com)');
    if (!out.username) out.username = out.address;
  }
  if (b.purpose !== undefined) { if (!['enquiries', 'sales', 'general'].includes(b.purpose)) throw bad('Unknown purpose'); out.purpose = b.purpose; }
  if (b.new_sender_action !== undefined) { if (!['review', 'enquiry'].includes(b.new_sender_action)) throw bad('Unknown option'); out.new_sender_action = b.new_sender_action; }
  if (b.imap_port !== undefined) { const p = parseInt(b.imap_port, 10); if (!(p >= 1 && p <= 65535)) throw bad('Port must be 1–65535'); out.imap_port = p; }
  if (b.first_sync_days !== undefined) { const d = parseInt(b.first_sync_days, 10); if (!(d >= 1 && d <= 365)) throw bad('First read must be 1–365 days'); out.first_sync_days = d; }
  for (const k of ['imap_secure', 'is_active', 'is_reply_to', 'read_sent']) if (b[k] !== undefined) out[k] = !!b[k];
  if (b.password) out.password_enc = sealPassword(b.password);
  return out;
}

router.get('/shared-mailboxes', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${MB_PUBLIC},
              (SELECT COUNT(*) FROM crm_emails e WHERE e.mailbox_id = m.id AND e.review_status = 'to_review')::int AS to_review
         FROM crm_shared_mailboxes m
        WHERE deleted_at IS NULL AND company_id = $1 ORDER BY address`, [companyOf(req)]);
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, err); }
});

async function clearOtherReplyTo(companyId, keepId) {
  await pool.query(`UPDATE crm_shared_mailboxes SET is_reply_to = false WHERE company_id = $1 AND id <> $2 AND is_reply_to`, [companyId, keepId]);
}

router.post('/shared-mailboxes', requirePermission('crm', 'edit'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    if (companyId == null) throw bad('Choose a company first');
    const f = mailboxFields(req.body || {}, { creating: true });
    if (!f.password_enc) throw bad('Password is required (an app password if the mailbox uses two-step login)');
    const cols = Object.keys(f);
    // Only one "customers reply here" address: switch the old one off first.
    if (f.is_reply_to) await clearOtherReplyTo(companyId, 0);
    const { rows: [m] } = await pool.query(
      `INSERT INTO crm_shared_mailboxes (company_id, created_by, ${cols.join(', ')})
       VALUES ($1, $2, ${cols.map((_, i) => `$${i + 3}`).join(', ')}) RETURNING id`,
      [companyId, req.user?.userId ?? req.user?.id ?? null, ...cols.map(k => f[k])]);
    const { rows: [out] } = await pool.query(`SELECT ${MB_PUBLIC} FROM crm_shared_mailboxes WHERE id = $1`, [m.id]);
    res.status(201).json({ success: true, data: out });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ success: false, error: 'That address is already connected' });
    fail(res, err);
  }
});

router.put('/shared-mailboxes/:id', requirePermission('crm', 'edit'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const f = mailboxFields(req.body || {}, { creating: false });
    // A changed server / login / folder starts reading afresh.
    const reset = ['imap_host', 'imap_port', 'username', 'folder', 'address'].some(k => f[k] !== undefined);
    const cols = Object.keys(f);
    if (!cols.length) throw bad('Nothing to change');
    if (f.is_reply_to) await clearOtherReplyTo(companyId, Number(req.params.id) || 0);
    const { rows: [m] } = await pool.query(
      `UPDATE crm_shared_mailboxes SET ${cols.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = NOW()
              ${reset ? ', last_uid = NULL, uid_validity = NULL, sent_last_uid = NULL, sent_uid_validity = NULL' : (f.sent_folder !== undefined ? ', sent_last_uid = NULL, sent_uid_validity = NULL' : '')}
        WHERE id = $${cols.length + 1} AND company_id = $${cols.length + 2} AND deleted_at IS NULL RETURNING id`,
      [...cols.map(k => f[k]), req.params.id, companyId]);
    if (!m) throw bad('Mailbox not found', 404);
    const { rows: [out] } = await pool.query(`SELECT ${MB_PUBLIC} FROM crm_shared_mailboxes WHERE id = $1`, [m.id]);
    res.json({ success: true, data: out });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ success: false, error: 'That address is already connected' });
    fail(res, err);
  }
});

router.delete('/shared-mailboxes/:id', requirePermission('crm', 'delete'), async (req, res) => {
  try {
    // Stops reading; e-mails already filed stay on their records.
    const { rowCount } = await pool.query(
      `UPDATE crm_shared_mailboxes SET deleted_at = NOW(), is_active = false, is_reply_to = false, password_enc = NULL
        WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL`, [req.params.id, companyOf(req)]);
    if (!rowCount) throw bad('Mailbox not found', 404);
    res.json({ success: true });
  } catch (err) { fail(res, err); }
});

// Test a connection — saved mailbox (:id) or the form's values before saving (no id).
router.post('/shared-mailboxes/test', requirePermission('crm', 'edit'), async (req, res) => {
  try {
    const b = req.body || {};
    let mb = { imap_host: b.imap_host, imap_port: b.imap_port || 993, imap_secure: b.imap_secure !== false, username: b.username || b.address, folder: b.folder || 'INBOX' };
    let password = b.password;
    if (b.id) {
      const { rows: [saved] } = await pool.query(
        `SELECT * FROM crm_shared_mailboxes WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL`, [b.id, companyOf(req)]);
      if (!saved) throw bad('Mailbox not found', 404);
      mb = { ...saved, ...Object.fromEntries(Object.entries(mb).filter(([, v]) => v !== undefined && v !== '')) };
      password = password || openPassword(saved.password_enc);
    }
    if (!mb.imap_host || !mb.username || !password) throw bad('Server, username and password are needed to test');
    res.json({ success: true, data: await testConnection(mb, password) });
  } catch (err) { fail(res, err); }
});

router.post('/shared-mailboxes/:id/sync', requirePermission('crm', 'edit'), async (req, res) => {
  try {
    const { rows: [m] } = await pool.query(
      `SELECT id FROM crm_shared_mailboxes WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL`, [req.params.id, companyOf(req)]);
    if (!m) throw bad('Mailbox not found', 404);
    res.json({ success: true, data: await syncMailbox(m.id) });
  } catch (err) { fail(res, err); }
});

// ── To review: file / make an enquiry / ignore ──────────────────────────────
async function reviewRow(req) {
  const { rows: [e] } = await pool.query(
    `SELECT * FROM crm_emails WHERE id = $1 AND company_id = $2 AND direction = 'inbound'`, [req.params.id, companyOf(req)]);
  if (!e) throw bad('E-mail not found', 404);
  return e;
}

router.post('/emails/:id/file', requirePermission('crm', 'edit'), async (req, res) => {
  try {
    const e = await reviewRow(req);
    const links = await emailLinks(companyOf(req), req.body || {});
    if (!links.lead_id && !links.opportunity_id && !links.contact_id && !links.crm_account_id) throw bad('Choose where to file it');
    const { rows: [row] } = await pool.query(
      `UPDATE crm_emails SET lead_id = $1, opportunity_id = $2, contact_id = $3, crm_account_id = $4, review_status = 'filed'
        WHERE id = $5 RETURNING *`,
      [links.lead_id, links.opportunity_id, links.contact_id, links.crm_account_id, e.id]);
    if (e.review_status !== 'filed') await logEmailActivity(pool, row, { employeeId: req.user?.employee_id ?? null, userId: req.user?.userId ?? req.user?.id });
    const { rows: [out] } = await pool.query(`${EMAIL_SELECT} WHERE e.id = $1`, [e.id]);
    res.json({ success: true, data: out });
  } catch (err) { fail(res, err); }
});

router.post('/emails/:id/create-enquiry', requirePermission('crm', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    const e = await reviewRow(req);
    if (e.lead_id) throw bad('This e-mail is already on an enquiry', 409);
    await client.query('BEGIN');
    const lead = await enquiryFromEmail(client, companyOf(req), e, { createdBy: req.user?.userId ?? req.user?.id ?? null });
    const { rows: [row] } = await client.query(
      `UPDATE crm_emails SET lead_id = $1, review_status = 'enquiry_created' WHERE id = $2 RETURNING *`, [lead.id, e.id]);
    await logEmailActivity(client, row, { employeeId: req.user?.employee_id ?? null, userId: req.user?.userId ?? req.user?.id });
    await client.query('COMMIT');
    res.status(201).json({ success: true, data: { email_id: e.id, lead } });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err); }
  finally { client.release(); }
});

router.post('/emails/:id/ignore', requirePermission('crm', 'edit'), async (req, res) => {
  try {
    const e = await reviewRow(req);
    await pool.query(`UPDATE crm_emails SET review_status = 'ignored' WHERE id = $1`, [e.id]);
    res.json({ success: true });
  } catch (err) { fail(res, err); }
});

/**
 * Append the open-tracking pixel to an outgoing message, when the company has
 * asked for it AND a public URL exists to point at.
 *
 * Two guards, both deliberate:
 *
 *  - `crm_settings.email_open_tracking` is opt-IN and defaults false. Tracking
 *    whether a customer opened a message without the company having switched it
 *    on is not a decision this code gets to make.
 *  - PUBLIC_BASE_URL must be set. Without it the only URL available is
 *    http://localhost:5000, and embedding that in a customer's inbox produces a
 *    broken image in every message and records nothing. Skipping is the correct
 *    failure: the caller is told `tracking: 'no_public_base_url'` rather than
 *    the message silently going out damaged.
 */
async function buildTrackedHtml(html, emailId, companyId) {
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (!base) return { html, tracking: 'no_public_base_url' };

  try {
    const { rows } = await pool.query(
      `SELECT email_open_tracking FROM crm_settings WHERE company_id = $1`, [companyId]
    );
    if (!rows[0]?.email_open_tracking) return { html, tracking: 'disabled' };
  } catch {
    // A settings read that fails must not be read as consent.
    return { html, tracking: 'settings_unavailable' };
  }

  const pixel = `<img src="${base}/api/crm/emails/${emailId}/track-open" width="1" height="1" alt="" style="display:none" />`;
  return { html: `${html}${pixel}`, tracking: 'enabled' };
}

/**
 * The tracking pixel itself.
 *
 * GET, not POST: an <img> in an email issues a GET, so the original POST route
 * could never have been reached by a mail client even if it had been public.
 * It is exported separately and mounted WITHOUT verifyToken ahead of the
 * authenticated /crm mount (see server.js) — mounted inside this router it sat
 * behind the token gate, which no email client carries.
 *
 * Always returns the GIF, including for an unknown id: a tracker that 404s tells
 * the recipient's client something is wrong with the message.
 */
export const trackOpenRouter = express.Router();
trackOpenRouter.get('/emails/:id/track-open', async (req, res) => {
  try {
    await pool.query(
      `UPDATE crm_emails SET opened_at = NOW() WHERE id = $1 AND opened_at IS NULL`,
      [req.params.id]
    );
  } catch (err) {
    console.warn(JSON.stringify({
      ts: new Date().toISOString(), level: 'WARN', event: 'email_open_track_failed',
      emailId: req.params.id, message: err.message,
    }));
  }
  const GIF_1x1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  res.set({ 'Content-Type': 'image/gif', 'Content-Length': GIF_1x1.length, 'Cache-Control': 'no-cache, no-store' });
  res.end(GIF_1x1);
});

// ─── Routes: Email Templates ───────────────────────────────────────────────────
// email_templates is shared with Recruitment (recruitment.repository.js —
// template_name/template_type columns, same table, different rows). Both
// modules previously read/wrote it with no company_id and no module
// discriminator at all, so every tenant saw every template from both
// modules. Migration 20260812000001 added company_id/module; scoped here to
// module='crm' and this request's tenant, same NULL-company_id="pre-scoping
// legacy row, still visible" convention this file's own email-sequences
// routes already use just below (company_id = $1 OR company_id IS NULL).

router.get('/email-templates', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { rows } = await pool.query(
      `SELECT * FROM email_templates
        WHERE is_active = true AND module = 'crm'
          AND (company_id = $1 OR company_id IS NULL)
        ORDER BY created_at DESC`,
      [companyId]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/email-templates', requirePermission('crm', 'add'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { name, category, stage_trigger, subject, body_html, variables } = req.body;
    if (!name || !subject) return res.status(400).json({ success: false, message: 'name and subject are required' });
    const { rows } = await pool.query(
      `INSERT INTO email_templates (name, category, stage_trigger, subject, body_html, variables, company_id, module)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'crm') RETURNING *`,
      [name, category, stage_trigger || null, subject, body_html || '', JSON.stringify(variables || []), companyId]
    );
    res.json({ success: true, data: rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.put('/email-templates/:id', requirePermission('crm', 'edit'), captureBefore('email_templates'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { name, category, stage_trigger, subject, body_html, variables } = req.body;
    const { rows } = await pool.query(
      `UPDATE email_templates SET name=$1, category=$2, stage_trigger=$3, subject=$4, body_html=$5, variables=$6
       WHERE id=$7 AND is_active=true AND module='crm' AND (company_id=$8 OR company_id IS NULL)
       RETURNING *`,
      [name, category, stage_trigger || null, subject, body_html || '', JSON.stringify(variables || []), req.params.id, companyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Template not found' });
    res.json({ success: true, data: rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.delete('/email-templates/:id', requirePermission('crm', 'delete'), captureBefore('email_templates'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { rows } = await pool.query(
      `UPDATE email_templates SET is_active=false
        WHERE id=$1 AND module='crm' AND (company_id=$2 OR company_id IS NULL)
        RETURNING id`,
      [req.params.id, companyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Template not found' });
    res.json({ success: true, message: 'Template deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── Routes: Email Sequences ───────────────────────────────────────────────────

// A step as the editor sends it → the row crm_email_sequence_steps stores.
// The editor used to send { day_offset, template_id } while this file stored
// { delay_days, subject, body_html }: every saved step got delay 0 and an empty
// email, so a journey sent blank mail on day 0 (fixed 3 Dec 26). A picked
// template now fills the subject and body; typed values win.
async function normaliseSteps(db, companyId, steps) {
  const out = [];
  for (const [i, raw] of (Array.isArray(steps) ? steps : []).entries()) {
    const st = raw || {};
    let subject = st.subject || null;
    let body = st.body_html || null;
    if (st.template_id && (!subject || !body)) {
      const { rows: [t] } = await db.query(
        'SELECT subject, body_html FROM email_templates WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)',
        [st.template_id, companyId]);
      subject = subject || t?.subject || null;
      body = body || t?.body_html || null;
    }
    out.push({
      step_order: st.step_order ?? i + 1,
      delay_days: parseInt(st.delay_days ?? st.day_offset ?? 0, 10) || 0,
      subject, body_html: body,
    });
  }
  return out;
}

router.get('/email-sequences', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { rows } = await pool.query(
      `SELECT s.*,
              (SELECT COUNT(*) FROM sequence_enrollments WHERE sequence_id = s.id AND status='active') AS enrolled_count,
              -- Steps, so the editor opens a sequence with its real steps (it
              -- used to open every sequence as one blank step and save that).
              COALESCE((SELECT json_agg(json_build_object('step_order', st.step_order, 'delay_days', st.delay_days,
                                                         'subject', st.subject, 'body_html', st.body_html)
                                        ORDER BY st.step_order)
                          FROM crm_email_sequence_steps st WHERE st.sequence_id = s.id), '[]'::json) AS steps
       FROM email_sequences s
       WHERE (s.company_id = $1 OR s.company_id IS NULL)
       ORDER BY s.created_at DESC`,
      [companyId]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/email-sequences', requirePermission('crm', 'add'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { name, trigger_stage, steps, is_active = true } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'name is required' });
    // Steps live in `crm_email_sequence_steps`, one row per step — this used to
    // write a JSON blob into `email_sequences.steps`, a column that does not
    // exist, so creating a sequence 500'd every time. The child table is the
    // schema's own answer; writing both in one transaction keeps a sequence from
    // existing without its steps.
    const client = await pool.connect();
    let created;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO email_sequences (name, trigger, trigger_stage, is_active, company_id)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [name, trigger_stage || null, trigger_stage || null, Boolean(is_active), companyId]
      );
      created = rows[0];
      const list = await normaliseSteps(client, companyId, steps);
      for (let i = 0; i < list.length; i++) {
        const s = list[i] || {};
        await client.query(
          `INSERT INTO crm_email_sequence_steps
             (sequence_id, step_order, delay_days, subject, body_html)
           VALUES ($1,$2,$3,$4,$5)`,
          [created.id, s.step_order ?? i + 1, s.delay_days ?? 0, s.subject || null, s.body_html || null]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }

    res.json({ success: true, data: { ...created, steps: steps || [] } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.put('/email-sequences/:id', requirePermission('crm', 'edit'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { name, trigger_stage, steps, is_active } = req.body;
    // Same shape as the create path: the sequence row carries no `steps`
    // column (that column never existed — every update 500'd), so steps are
    // replaced wholesale in `crm_email_sequence_steps` inside one transaction.
    const client = await pool.connect();
    let updated;
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE email_sequences
         SET name          = COALESCE($1, name),
             trigger       = COALESCE($2, trigger),
             -- '' = manual enrolment only (8 Dec 26); absent = unchanged.
             trigger_stage = CASE WHEN $3::text = '' THEN NULL ELSE COALESCE($3, trigger_stage) END,
             is_active     = COALESCE($4, is_active)
         WHERE id = $5 AND (company_id = $6 OR company_id IS NULL)
         RETURNING *`,
        [
          name ?? null,
          trigger_stage ?? null, trigger_stage ?? null,
          is_active !== undefined ? Boolean(is_active) : null,
          req.params.id, companyId,
        ]
      );
      if (!result.rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, message: 'Sequence not found' });
      }
      updated = result.rows[0];

      if (steps !== undefined) {
        await client.query(`DELETE FROM crm_email_sequence_steps WHERE sequence_id = $1`, [updated.id]);
        const list = await normaliseSteps(client, companyId, steps);
        for (let i = 0; i < list.length; i++) {
          const st = list[i] || {};
          await client.query(
            `INSERT INTO crm_email_sequence_steps
               (sequence_id, step_order, delay_days, subject, body_html)
             VALUES ($1,$2,$3,$4,$5)`,
            [updated.id, st.step_order ?? i + 1, st.delay_days ?? 0, st.subject || null, st.body_html || null]
          );
        }
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }

    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * Delete a sequence.
 *
 * Refuses while people are still enrolled. `sequence_enrollments` now cascades
 * on delete (migration 20260909000001), so without this check removing a journey
 * would silently take its enrolments and their event history with it — and
 * before that FK existed it did something worse, stranding them as orphans
 * pointing at a journey that no longer exists. Deactivating stops a journey
 * sending without destroying what it did.
 */
router.delete('/email-sequences/:id', requirePermission('crm', 'delete'), captureBefore('email_sequences'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { rows: [live] } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM sequence_enrollments
        WHERE sequence_id = $1 AND status IN ('active','paused')`,
      [req.params.id]
    );
    if (live.n > 0) {
      return res.status(409).json({
        success: false,
        message: `${live.n} ${live.n === 1 ? 'person is' : 'people are'} still enrolled in this journey. Deactivate it to stop it sending, or stop the enrolments first.`,
        enrolled: live.n,
      });
    }
    const { rowCount } = await pool.query(
      `DELETE FROM email_sequences WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)`,
      [req.params.id, companyId]
    );
    if (!rowCount) return res.status(404).json({ success: false, message: 'Sequence not found' });
    res.json({ success: true, message: 'Sequence deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/email-sequences/:id/enroll', requirePermission('crm', 'add'), async (req, res) => {
  try {
    const { lead_id } = req.body;
    if (!lead_id) return res.status(400).json({ success: false, message: 'lead_id is required' });
    // Both ends belong to the caller's company (8 Dec 26) — this took any
    // tenant's sequence id and any tenant's enquiry id.
    const companyId = companyOf(req);
    const { rows: seqRows } = await pool.query(
      `SELECT id FROM email_sequences WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`, [req.params.id, companyId]);
    if (!seqRows.length) return res.status(404).json({ success: false, message: 'Sequence not found' });
    const { rows: [lead] } = await pool.query(
      `SELECT id, email, company_id FROM leads WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`,
      [lead_id, companyId]);
    if (!lead) return res.status(404).json({ success: false, message: 'Enquiry not found' });
    if (!String(lead.email || '').trim()) return res.status(400).json({ success: false, message: 'This enquiry has no e-mail address' });
    const { rows: existing } = await pool.query(
      `SELECT id FROM sequence_enrollments WHERE sequence_id=$1 AND lead_id=$2 AND status='active'`,
      [req.params.id, lead_id]
    );
    if (existing.length) return res.status(409).json({ success: false, message: 'Lead already enrolled in this sequence' });
    const { rows } = await pool.query(
      `INSERT INTO sequence_enrollments (sequence_id, lead_id, company_id, email, next_send_at, enrolled_by)
       VALUES ($1,$2,$3,$4,NOW(),$5) RETURNING *`,
      [req.params.id, lead_id, lead.company_id, lead.email, req.user?.userId ?? null]
    );
    res.json({ success: true, data: rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── Routes: Analytics ────────────────────────────────────────────────────────

router.get('/email-analytics', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const [totalRes, openRes, clickRes, replyRes, hoursRes, tplRes] = await Promise.allSettled([
      pool.query(`SELECT COUNT(*) as total FROM crm_emails WHERE direction='outbound' AND status='sent' AND company_id=$1`, [companyId]),
      pool.query(`SELECT ROUND(100.0 * COUNT(*) FILTER(WHERE opened_at IS NOT NULL) / NULLIF(COUNT(*),0), 1) as rate FROM crm_emails WHERE direction='outbound' AND status='sent' AND company_id=$1`, [companyId]),
      pool.query(`SELECT ROUND(100.0 * COUNT(*) FILTER(WHERE clicked_at IS NOT NULL) / NULLIF(COUNT(*),0), 1) as rate FROM crm_emails WHERE direction='outbound' AND status='sent' AND company_id=$1`, [companyId]),
      pool.query(`SELECT ROUND(100.0 * COUNT(*) FILTER(WHERE status='received') / NULLIF(COUNT(*) FILTER(WHERE status='sent'),0), 1) as rate FROM crm_emails WHERE company_id=$1`, [companyId]),
      pool.query(`SELECT EXTRACT(HOUR FROM sent_at)::INT as hour, ROUND(100.0 * COUNT(*) FILTER(WHERE opened_at IS NOT NULL) / NULLIF(COUNT(*),0), 1) as open_rate FROM crm_emails WHERE direction='outbound' AND status='sent' AND company_id=$1 GROUP BY 1 ORDER BY 1`, [companyId]),
      pool.query(`SELECT t.name, COUNT(*) FILTER(WHERE e.opened_at IS NOT NULL) as opens, COUNT(*) FILTER(WHERE e.clicked_at IS NOT NULL) as clicks FROM crm_emails e JOIN email_templates t ON t.subject = e.subject WHERE e.direction='outbound' AND e.status='sent' AND e.company_id=$1 GROUP BY t.name ORDER BY opens DESC LIMIT 5`, [companyId]),
    ]);

    res.json({
      success: true,
      data: {
        total_sent: totalRes.status === 'fulfilled' ? parseInt(totalRes.value.rows[0]?.total || 0) : 0,
        open_rate: openRes.status === 'fulfilled' ? parseFloat(openRes.value.rows[0]?.rate || 0) : 0,
        click_rate: clickRes.status === 'fulfilled' ? parseFloat(clickRes.value.rows[0]?.rate || 0) : 0,
        reply_rate: replyRes.status === 'fulfilled' ? parseFloat(replyRes.value.rows[0]?.rate || 0) : 0,
        best_send_times: hoursRes.status === 'fulfilled' ? hoursRes.value.rows : [],
        top_templates: tplRes.status === 'fulfilled' ? tplRes.value.rows : [],
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
