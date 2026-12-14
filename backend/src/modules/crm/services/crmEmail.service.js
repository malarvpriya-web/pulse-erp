/**
 * crmEmail.service.js — how a CRM e-mail goes out (8 Dec 26).
 *
 * What CRM Email is for: writing to a customer FROM the record (enquiry, deal
 * or contact), so the message is filed on that record's trail and everyone on
 * the deal can see what was said. It is not a mail client.
 *
 * It sends through the COMPANY mail server — Settings → Integrations → SMTP,
 * the same one notifications and Marketing Journeys use. Nobody connects a
 * personal mailbox (that screen asked every salesperson for their SMTP
 * password and its "Sync" never fetched anything). Replies go to the sender's
 * own address (Reply-To), so the customer's answer lands in their normal
 * mailbox; it can be logged on the record with "Log a received e-mail".
 *
 * Outcome is recorded honestly: status 'sent' only when the mail server
 * accepted it, otherwise 'failed' with the reason. Before, a send with no
 * mailbox saved an unsent row and the screen closed as if it had gone.
 */
import nodemailer from 'nodemailer';
import pool from '../../../config/db.js';
import { resolveConfig, allRequiredPresent } from '../../integrations/integrationConfig.js';

/** The shared mailbox customers should reply to (crm_shared_mailboxes.is_reply_to), if any. */
export async function sharedReplyTo(companyId, db = pool) {
  try {
    const { rows: [r] } = await db.query(
      `SELECT address FROM crm_shared_mailboxes WHERE company_id = $1 AND is_reply_to AND is_active AND deleted_at IS NULL LIMIT 1`,
      [companyId]);
    return r?.address || null;
  } catch { return null; }
}

export async function mailServerFor(companyId) {
  const cfg = await resolveConfig(companyId, 'smtp');
  return allRequiredPresent('smtp', cfg) ? cfg : null;
}

/** File the e-mail on the records it names — one activity, type 'email'. */
export async function logEmailActivity(db, email, { employeeId = null, userId = null } = {}) {
  if (!email.lead_id && !email.opportunity_id && !email.contact_id && !email.crm_account_id) return;
  const inbound = email.direction === 'inbound';
  const to = Array.isArray(email.to_emails) ? email.to_emails.join(', ') : (email.to_emails || '');
  await db.query(
    `INSERT INTO crm_activities
       (company_id, activity_type, subject, description, activity_date, status,
        lead_id, opportunity_id, account_id, contact_id, performed_by, created_by)
     VALUES ($1,'email',$2,$3,COALESCE($4, NOW()),'completed',$5,$6,$7,$8,$9,$10)`,
    [email.company_id,
     `${inbound ? 'E-mail received' : 'E-mail sent'}: ${email.subject || '(no subject)'}`.slice(0, 250),
     inbound ? `From ${email.from_email || 'customer'}` : `To ${to}`,
     inbound ? email.received_at : email.sent_at,
     email.lead_id, email.opportunity_id, email.crm_account_id, email.contact_id, employeeId, userId]);
}

/**
 * Send one saved e-mail row (status draft / scheduled / failed) now.
 * Returns the updated row. Never throws for a mail-server refusal — that is
 * recorded on the row as 'failed' with send_error.
 */
export async function sendSavedEmail(emailId, { replyTo = null, employeeId = null, userId = null } = {}) {
  const { rows: [e] } = await pool.query(`SELECT * FROM crm_emails WHERE id = $1`, [emailId]);
  if (!e) throw Object.assign(new Error('E-mail not found'), { statusCode: 404 });
  const cfg = await mailServerFor(e.company_id);
  if (!cfg) {
    const { rows: [r] } = await pool.query(
      `UPDATE crm_emails SET status = 'failed', is_draft = false,
              send_error = 'The company mail server is not set up (Settings → Integrations → SMTP)'
        WHERE id = $1 RETURNING *`, [e.id]);
    return r;
  }
  const port = parseInt(cfg.SMTP_PORT || '587', 10);
  const transport = nodemailer.createTransport({
    host: cfg.SMTP_HOST, port,
    secure: cfg.SMTP_SECURE === 'ssl' || cfg.SMTP_SECURE === 'true' || port === 465,
    auth: { user: cfg.SMTP_USER, pass: cfg.SMTP_PASS },
  });
  const from = cfg.SMTP_FROM || cfg.SMTP_USER;
  const to = Array.isArray(e.to_emails) ? e.to_emails : [];
  const cc = Array.isArray(e.cc_emails) ? e.cc_emails : [];
  // Replies go to the shared mailbox marked "customers reply here" (e.g. sales@)
  // so Pulse reads them back and files them on this record — and to the sender.
  const shared = await sharedReplyTo(e.company_id);
  const replyList = [...new Set([shared, replyTo].filter(Boolean))];
  try {
    const info = await transport.sendMail({
      from, to: to.join(','), cc: cc.join(',') || undefined,
      replyTo: replyList.length ? replyList.join(', ') : undefined,
      subject: e.subject, html: e.body_html || '', text: e.body_text || undefined,
    });
    const { rows: [r] } = await pool.query(
      `UPDATE crm_emails SET status = 'sent', is_draft = false, sent_at = NOW(), send_error = NULL,
              from_email = $2, message_id = COALESCE($3, message_id)
        WHERE id = $1 RETURNING *`, [e.id, from, info?.messageId || null]);
    await logEmailActivity(pool, r, { employeeId, userId }).catch(() => {});
    return r;
  } catch (err) {
    const msg = String(err?.message || 'The mail server refused the message');
    const friendly = /ENOTFOUND|ECONNREFUSED/.test(msg) ? 'Could not reach the mail server — check Settings → Integrations → SMTP'
      : /auth|535|534/i.test(msg) ? 'The mail server refused the login — check Settings → Integrations → SMTP'
      : /ETIMEDOUT|timeout/i.test(msg) ? 'The mail server did not answer in time — try again'
      : msg;
    const { rows: [r] } = await pool.query(
      `UPDATE crm_emails SET status = 'failed', is_draft = false, send_error = $2 WHERE id = $1 RETURNING *`, [e.id, friendly]);
    return r;
  }
}

/** Scheduled e-mails that are due. Called every minute by the cron. */
export async function sendDueScheduled() {
  const { rows } = await pool.query(
    `UPDATE crm_emails SET status = 'draft'
      WHERE id IN (SELECT id FROM crm_emails WHERE status = 'scheduled' AND scheduled_at <= NOW()
                    ORDER BY scheduled_at LIMIT 20 FOR UPDATE SKIP LOCKED)
      RETURNING id, sent_by`);
  let sent = 0;
  for (const r of rows) {
    const { rows: [u] } = await pool.query(
      `SELECT u.email, u.employee_id FROM users u WHERE u.id = $1`, [r.sent_by]).catch(() => ({ rows: [] }));
    const out = await sendSavedEmail(r.id, { replyTo: u?.email || null, employeeId: u?.employee_id || null, userId: r.sent_by });
    if (out?.status === 'sent') sent++;
  }
  return { due: rows.length, sent };
}
