/**
 * publicSign.routes.js — Public (no-login) signing surface
 *
 * Mounted at /api/sign WITHOUT verifyToken. Every route is gated by a
 * cryptographically-random per-signer token delivered by e-mail (or copied by
 * the sender, or opened by the signer from "Waiting for me" in Pulse). The
 * recipient opens /sign/:token, optionally verifies an OTP, fills their own
 * fields and applies their signature.
 *
 * Hardened 26–27 Nov 26: expiry, revoked / declined status, CC role and
 * sequential turn are re-checked on EVERY action (they used to be checked only
 * when the page opened, so a direct POST could still sign); a signer can write
 * only their own fields; attachments are type- and count-limited; OTP and
 * payment signatures are compared in constant time; CC rows never count
 * towards completion.
 *
 * No authenticated user context exists here, so audit rows record the signer.
 */

import { Router } from 'express';
import crypto from 'crypto';
import multer from 'multer';
import pool from '../../shared/db.js';
import * as esign from '../../../services/esign.service.js';
import { emitEsignEvent } from '../../../services/esignWebhook.service.js';
import { sendSignerOtp, sendSigningInvite } from '../../../utils/mailer.js';
import { sendSms } from '../../../utils/sms.js';
import { generateOtp } from '../../../utils/otp.js';
import { dbRateLimit } from '../../../middlewares/rateLimit.js';
import { resolveConfig } from '../../integrations/integrationConfig.js';
import { gate, localIso, applySignature, declineSigning, signerFields } from '../signCore.js';
import { notifyInternalSigner } from '../esignCore.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

// Every OTP send bills real money (SMS) and can be aimed at a third party's
// phone, so throttle on the signing token rather than the caller's IP.
const otpSendLimit = dbRateLimit({ windowMs: 60 * 60 * 1000, max: 5, bucket: 'esign_otp', key: req => req.params.token });

const safe = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) { console.error('[publicSign]', e.message); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
};

async function audit(signing_id, event, req, actor, extra = {}) {
  try {
    await pool.query(
      `INSERT INTO signature_audit_log (signing_id, event, actor_name, actor_ip, actor_ua, event_data)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [signing_id, event, actor || 'Signer', req.ip || req.headers['x-forwarded-for'] || null,
       req.headers['user-agent'] || null, JSON.stringify(extra)]);
  } catch (_) {}
}

/** Resolve a token to { signing, signer }. signer is null only for very old single-recipient rows. */
async function resolve(token) {
  if (!/^[a-f0-9]{32,128}$/i.test(String(token || ''))) return { signing: null, signer: null };
  const { rows: sr } = await pool.query(`SELECT * FROM signature_signers WHERE sign_token = $1 LIMIT 1`, [token]);
  if (sr[0]) {
    const { rows: dr } = await pool.query(`SELECT * FROM document_signings WHERE id = $1`, [sr[0].signing_id]);
    return { signing: dr[0] || null, signer: sr[0] };
  }
  const { rows: dr } = await pool.query(`SELECT * FROM document_signings WHERE sign_token = $1 LIMIT 1`, [token]);
  return { signing: dr[0] || null, signer: null };
}

const publicSigner = s => s ? {
  id: s.id, name: s.signer_name, email: s.signer_email, role: s.role, status: s.status, signing_order: s.signing_order,
} : null;

const stop = (res, g) => res.status(g.status).json({ success: false, error: g.error });
const sameCode = (a, b) => {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};
const ATTACH_EXT = ['pdf', 'png', 'jpg', 'jpeg', 'doc', 'docx', 'xls', 'xlsx', 'txt'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/* ── GET /:token — signing context for the recipient ─────────────────────── */
router.get('/:token', safe(async (req, res) => {
  const { signing, signer } = await resolve(req.params.token);
  const g = await gate(signing, signer, { allowDone: true });
  if (g) return stop(res, g);

  const fields = await signerFields(signing, signer);

  await audit(signing.id, 'link_opened', req, signer?.signer_name || signing.recipient_name);

  res.json({
    success: true,
    data: {
      title: signing.title,
      doc_type: signing.doc_type,
      message: signing.message,
      status: signer ? signer.status : signing.status,
      already_signed: signer ? signer.status === 'signed' : signing.status === 'signed',
      all_signed: signing.status === 'signed',
      has_source: !!signing.source_file_path,
      page_count: signing.page_count,
      expiry_date: localIso(signing.expiry_date),
      require_otp: !!signing.require_otp,
      has_phone: !!signer?.signer_phone,
      allow_delegate: !!signer,
      payment_required: !!signing.payment_required,
      payment_status: signing.payment_status,
      payment_amount: signing.payment_amount != null ? Number(signing.payment_amount) : null,
      payment_currency: signing.payment_currency,
      payment_note: signing.payment_note,
      signer: publicSigner(signer) || { name: signing.recipient_name, email: signing.recipient_email },
      fields,
    },
  });
}));

/* ── GET /:token/source — stream the PDF to render in the browser ────────── */
router.get('/:token/source', safe(async (req, res) => {
  const { signing, signer } = await resolve(req.params.token);
  const g = await gate(signing, signer, { allowDone: true });
  if (g) return stop(res, g);
  if (!signing.source_file_path) return res.status(404).json({ success: false, error: 'No document to display.' });
  const buf = esign.readFile(signing.source_file_path);
  if (!buf) return res.status(404).json({ success: false, error: 'Document file missing.' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="document.pdf"`);
  res.send(buf);
}));

/* ── POST /:token/otp — send a one-time code ─────────────────────────────── */
router.post('/:token/otp', otpSendLimit, safe(async (req, res) => {
  const { signing, signer } = await resolve(req.params.token);
  const g = await gate(signing, signer);
  if (g) return stop(res, g);
  if (!signer) return res.status(400).json({ success: false, error: 'OTP verification is not available for this request.' });

  const channel = (req.body?.channel === 'sms' && signer.signer_phone) ? 'sms' : 'email';
  const otp = generateOtp();
  const expires = new Date(Date.now() + 10 * 60 * 1000);
  await pool.query(
    `UPDATE signature_signers SET otp_code = $1, otp_expires_at = $2, otp_attempts = 0, otp_channel = $4, updated_at = NOW() WHERE id = $3`,
    [otp, expires, signer.id, channel]);

  let sent = false, dest = signer.signer_email;
  try {
    if (channel === 'sms') {
      dest = signer.signer_phone;
      const r = await sendSms(signer.signer_phone, `Your Pulse Sign verification code is ${otp}. It expires in 10 minutes.`);
      sent = r.sent;
    } else {
      const r = await sendSignerOtp(signer.signer_email, otp, { documentTitle: signing.title, companyId: signing.company_id });
      sent = r.sent;
    }
  } catch (e) { console.error('[publicSign] otp send failed:', e.message); }

  await audit(signing.id, 'otp_sent', req, signer.signer_name, { channel, to: dest });
  res.json({ success: true, sent, channel, message: sent ? `A verification code was sent to ${dest}` : `The code could not be delivered to ${dest}. Ask the sender to check the mail settings.` });
}));

/* ── POST /:token/sign — apply signature + field values ──────────────────── */
router.post('/:token/sign', safe(async (req, res) => {
  const { otp, fields = [], signature_type = 'typed', signature_data, typed_name } = req.body || {};
  const { signing, signer } = await resolve(req.params.token);
  const g = await gate(signing, signer);
  if (g) return stop(res, g);

  if (signing.payment_required && signing.payment_status !== 'paid') {
    return res.status(402).json({ success: false, error: 'Please complete the required payment before signing.' });
  }
  if (!['typed', 'drawn', 'uploaded'].includes(signature_type)) return res.status(400).json({ success: false, error: 'Unknown signature type.' });
  if (signature_type === 'typed' && !String(typed_name || '').trim()) {
    return res.status(400).json({ success: false, error: 'Please type your full name to sign.' });
  }
  if (['drawn', 'uploaded'].includes(signature_type) && !/^data:image\/(png|jpe?g);base64,/.test(String(signature_data || ''))) {
    return res.status(400).json({ success: false, error: 'A drawn or uploaded (PNG / JPG) signature is required.' });
  }
  if (signature_data && String(signature_data).length > 3_000_000) return res.status(413).json({ success: false, error: 'The signature image is too large.' });

  if (signing.require_otp && signer) {
    if (!otp) return res.status(400).json({ success: false, error: 'Enter the verification code sent to you.' });
    if (signer.otp_attempts >= 3) return res.status(429).json({ success: false, error: 'Too many attempts. Request a new code.' });
    if (!signer.otp_code) return res.status(400).json({ success: false, error: 'Request a verification code first.' });
    if (!sameCode(signer.otp_code, otp)) {
      await pool.query(`UPDATE signature_signers SET otp_attempts = otp_attempts + 1 WHERE id = $1`, [signer.id]);
      return res.status(401).json({ success: false, error: 'Incorrect verification code.' });
    }
    if (signer.otp_expires_at && new Date(signer.otp_expires_at) < new Date()) {
      return res.status(401).json({ success: false, error: 'Verification code expired. Request a new one.' });
    }
  }

  const out = await applySignature({
    signing, signer, fields, req, method: 'link',
    signature: { type: signature_type, data: signature_data, name: typed_name },
  });
  res.json({ success: true, all_signed: out.all_signed });
}));

/* ── POST /:token/decline ────────────────────────────────────────────────── */
router.post('/:token/decline', safe(async (req, res) => {
  const reason = String(req.body?.reason || '').slice(0, 1000);
  const { signing, signer } = await resolve(req.params.token);
  const g = await gate(signing, signer);
  if (g) return stop(res, g);

  await declineSigning({ signing, signer, reason, req });
  res.json({ success: true });
}));

/* ── POST /:token/delegate { name, email, reason } — hand this slot to someone else ── */
router.post('/:token/delegate', safe(async (req, res) => {
  const name = String(req.body?.name || '').trim(), email = String(req.body?.email || '').trim();
  const reason = String(req.body?.reason || '').slice(0, 500);
  if (!name || !EMAIL.test(email)) return res.status(400).json({ success: false, error: 'Delegate name and a valid e-mail are required.' });

  const { signing, signer } = await resolve(req.params.token);
  if (!signer) return res.status(400).json({ success: false, error: 'This request cannot be delegated.' });
  const g = await gate(signing, signer);
  if (g) return stop(res, g);
  if (email.toLowerCase() === String(signer.signer_email).toLowerCase()) return res.status(400).json({ success: false, error: 'Enter someone else’s e-mail.' });

  const newToken = crypto.randomBytes(32).toString('hex');
  await pool.query(
    `UPDATE signature_signers SET
       signer_name = $2, signer_email = $3, sign_token = $4,
       delegated_from_name = $5, delegated_from_email = $6, delegate_reason = $7, delegated_at = NOW(),
       status = 'otp_sent', otp_code = NULL, otp_expires_at = NULL, otp_attempts = 0, updated_at = NOW()
     WHERE id = $1`,
    [signer.id, name, email, newToken, signer.signer_name, signer.signer_email, reason || null]);
  if (signer.signing_order === 1) {
    await pool.query(`UPDATE document_signings SET recipient_name = $2, recipient_email = $3, updated_at = NOW() WHERE id = $1`, [signing.id, name, email]);
  }

  let sent = false;
  try {
    const r = await sendSigningInvite(email, {
      signerName: name, documentTitle: signing.title, token: newToken,
      message: `Delegated to you by ${signer.signer_name}. ${signing.message || ''}`.trim(),
      expiryDate: signing.expiry_date, companyId: signing.company_id,
    });
    sent = r.sent;
  } catch (e) { console.error('[publicSign] delegate invite:', e.message); }

  await notifyInternalSigner(signing, { ...signer, signer_name: name, signer_email: email });
  await audit(signing.id, 'delegated', req, signer.signer_name, { to: email, reason });
  emitEsignEvent(signing.id, 'signer.delegated', { from: signer.signer_email, to: email, reason });
  res.json({ success: true, sent, message: `Signing responsibility delegated to ${email}` });
}));

/* ── Attachments uploaded by the signer ──────────────────────────────────── */
router.post('/:token/attachment', upload.single('file'), safe(async (req, res) => {
  const { signing, signer } = await resolve(req.params.token);
  const g = await gate(signing, signer);
  if (g) return stop(res, g);
  if (!req.file) return res.status(400).json({ success: false, error: 'No file provided.' });
  const ext = (req.file.originalname.split('.').pop() || '').toLowerCase();
  if (!ATTACH_EXT.includes(ext)) return res.status(415).json({ success: false, error: `Attach a PDF, image, Word, Excel or text file (${ATTACH_EXT.join(', ')}).` });
  const { rows: [cnt] } = await pool.query(`SELECT COUNT(*)::int AS n FROM signature_attachments WHERE signing_id = $1`, [signing.id]);
  if (cnt.n >= 20) return res.status(409).json({ success: false, error: 'This document already has the maximum of 20 attachments.' });

  const { relPath } = esign.saveBuffer(req.file.buffer, ext);
  const { rows: [att] } = await pool.query(
    `INSERT INTO signature_attachments
       (signing_id, signer_id, file_path, file_name, mime, size_bytes, uploaded_by_name, uploader_ip, company_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING id, file_name, mime, size_bytes, created_at`,
    [signing.id, signer?.id || null, relPath, req.file.originalname.slice(0, 200), req.file.mimetype,
     req.file.size, signer?.signer_name || signing.recipient_name, req.ip || null, signing.company_id]);
  await audit(signing.id, 'attachment_added', req, signer?.signer_name || signing.recipient_name, { file: req.file.originalname });
  res.status(201).json({ success: true, data: att });
}));

router.get('/:token/attachments', safe(async (req, res) => {
  const { signing, signer } = await resolve(req.params.token);
  const g = await gate(signing, signer, { allowDone: true });
  if (g) return stop(res, g);
  const { rows } = await pool.query(
    `SELECT id, file_name, mime, size_bytes, created_at FROM signature_attachments
      WHERE signing_id = $1 AND ($2::int IS NULL OR signer_id = $2) ORDER BY created_at`,
    [signing.id, signer?.id ?? null]);
  res.json({ success: true, data: rows });
}));

/* ══════════════════════════════════════════════════════════════════════════
   PAYMENT-ON-SIGN — Razorpay order + verify (amount is server-fixed)
   ══════════════════════════════════════════════════════════════════════════ */
router.post('/:token/payment/order', safe(async (req, res) => {
  const { signing, signer } = await resolve(req.params.token);
  const g = await gate(signing, signer);
  if (g) return stop(res, g);
  if (!signing.payment_required) return res.status(400).json({ success: false, error: 'No payment is required for this document.' });
  if (signing.payment_status === 'paid') return res.json({ success: true, already_paid: true });

  const amount = Number(signing.payment_amount || 0);
  if (amount <= 0) return res.status(400).json({ success: false, error: 'Invalid payment amount configured.' });

  // The tenant that raised the document is the one that must be paid (PULSE-01).
  const { RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: keySecret } = await resolveConfig(signing.company_id ?? null, 'razorpay');

  if (!keyId || !keySecret) {
    if (process.env.NODE_ENV === 'production') return res.status(503).json({ success: false, error: 'payment_gateway_not_configured' });
    const simId = `order_sim_${Date.now()}`;
    await pool.query(`UPDATE document_signings SET payment_order_id = $2, payment_status = 'pending' WHERE id = $1`, [signing.id, simId]);
    return res.json({ success: true, simulated: true, order_id: simId, amount: Math.round(amount * 100), currency: signing.payment_currency || 'INR', key_id: 'rzp_test_sim_key' });
  }

  try {
    const Razorpay = (await import('razorpay')).default;
    const rzp = new Razorpay({ key_id: keyId, key_secret: keySecret });
    const order = await rzp.orders.create({
      amount: Math.round(amount * 100), currency: signing.payment_currency || 'INR',
      receipt: `SIGN-${signing.id}`, notes: { signing_id: String(signing.id) },
    });
    await pool.query(`UPDATE document_signings SET payment_order_id = $2, payment_status = 'pending' WHERE id = $1`, [signing.id, order.id]);
    res.json({ success: true, order_id: order.id, amount: order.amount, currency: order.currency, key_id: keyId });
  } catch (e) {
    console.error('[publicSign] razorpay order:', e.message);
    res.status(502).json({ success: false, error: 'The payment gateway could not create the order. Please try again.' });
  }
}));

router.post('/:token/payment/verify', safe(async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  const { signing, signer } = await resolve(req.params.token);
  const g = await gate(signing, signer);
  if (g) return stop(res, g);
  if (!signing.payment_required) return res.status(400).json({ success: false, error: 'No payment is required for this document.' });
  if (razorpay_order_id && signing.payment_order_id && razorpay_order_id !== signing.payment_order_id) {
    return res.status(400).json({ success: false, error: 'This payment does not belong to this document.' });
  }

  const { RAZORPAY_KEY_SECRET: keySecret } = await resolveConfig(signing.company_id ?? null, 'razorpay');

  if (!keySecret) {
    if (process.env.NODE_ENV === 'production') return res.status(503).json({ success: false, error: 'payment_gateway_not_configured' });
    await pool.query(`UPDATE document_signings SET payment_status = 'paid', payment_ref = $2, updated_at = NOW() WHERE id = $1`,
      [signing.id, razorpay_payment_id || `pay_sim_${Date.now()}`]);
    await audit(signing.id, 'payment_captured', req, signer?.signer_name || signing.recipient_name, { simulated: true });
    emitEsignEvent(signing.id, 'payment.captured', { simulated: true });
    return res.json({ success: true, simulated: true });
  }

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ success: false, error: 'order_id, payment_id and signature are required.' });
  }
  const expected = crypto.createHmac('sha256', keySecret).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
  if (!sameCode(expected, razorpay_signature)) {
    return res.status(400).json({ success: false, error: 'Payment signature verification failed.' });
  }

  await pool.query(`UPDATE document_signings SET payment_status = 'paid', payment_ref = $2, updated_at = NOW() WHERE id = $1`,
    [signing.id, razorpay_payment_id]);
  await audit(signing.id, 'payment_captured', req, signer?.signer_name || signing.recipient_name, { payment_id: razorpay_payment_id });
  emitEsignEvent(signing.id, 'payment.captured', { payment_id: razorpay_payment_id });
  res.json({ success: true });
}));

/* ── GET /:token/signed-pdf — the completed document (only once everyone signed) ── */
router.get('/:token/signed-pdf', safe(async (req, res) => {
  const { signing, signer } = await resolve(req.params.token);
  const g = await gate(signing, signer, { allowDone: true });
  if (g) return stop(res, g);
  if (signing.status !== 'signed') return res.status(409).json({ success: false, error: 'Document is not fully signed yet.' });

  let relPath = signing.signed_pdf_path;
  if (!relPath) { const fin = await esign.finalizeSigning(signing.id); relPath = fin?.signed_pdf_path; }
  const buf = relPath ? esign.readFile(relPath) : null;
  if (!buf) return res.status(404).json({ success: false, error: 'Signed document not available.' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="signed-document.pdf"`);
  res.send(buf);
}));

export default router;
