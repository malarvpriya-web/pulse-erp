/**
 * signCore.js — the ONE implementation of "a signer signs / declines".
 *
 * Used by both ways a person can sign (27 Nov 26):
 *   · the public link  /sign/:token            (publicSign.routes.js)
 *   · inside Pulse with their saved signature   (signatures.routes.js /:id/sign-as-me)
 * so the rules — expiry, revoked / declined, CC, turn order, own fields only,
 * completion, filing, notifications — cannot drift apart between the two.
 */
import pool from '../shared/db.js';
import * as esign from '../../services/esign.service.js';
import { emitEsignEvent } from '../../services/esignWebhook.service.js';
import { sendSigningInvite } from '../../utils/mailer.js';
import { recount, onSigningCompleted, onSigningDeclined, notifyInternalSigner } from './esignCore.js';

const localIso = (d) => {
  if (!d) return null;
  if (d instanceof Date) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return String(d).slice(0, 10);
};
export { localIso };
export const isExpired = (s) => s.status === 'expired' || (s.expiry_date && localIso(s.expiry_date) < localIso(new Date()));

/** null when the signer may act, else { status, error }. */
export async function gate(signing, signer, { allowDone = false } = {}) {
  if (!signing) return { status: 404, error: 'This signing link is invalid or has been removed.' };
  if (!(allowDone && signing.status === 'signed') && isExpired(signing)) {
    if (['pending', 'sent'].includes(signing.status)) {
      await pool.query(`UPDATE document_signings SET status = 'expired', updated_at = NOW() WHERE id = $1`, [signing.id]).catch(() => {});
    }
    return { status: 410, error: 'This signing request has expired. Ask the sender for a new one.' };
  }
  if (signing.status === 'revoked') return { status: 410, error: 'The sender has withdrawn this signing request.' };
  if (signing.status === 'declined') return { status: 410, error: 'This signing request was declined and is no longer active.' };
  if (signing.status === 'pending') return { status: 409, error: 'This request has not been sent yet.' };
  if (!allowDone && (signing.is_locked || signing.status === 'signed')) return { status: 409, error: 'This document is already completed.' };
  if (signer) {
    if (signer.role === 'cc') return { status: 403, error: 'You are copied on this document; you do not need to sign it.' };
    if (signer.status === 'declined') return { status: 410, error: 'You declined this document.' };
    if (!allowDone && signer.status === 'signed') return { status: 409, error: 'You have already signed.' };
    if (signing.signing_mode === 'sequential' && signer.status !== 'signed') {
      const { rows: [e] } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM signature_signers
          WHERE signing_id = $1 AND role <> 'cc' AND signing_order < $2 AND status <> 'signed'`,
        [signing.id, signer.signing_order]);
      if (e.n > 0) return { status: 423, error: 'It is not your turn to sign yet. You will be told when the previous signer completes.' };
    }
  }
  return null;
}

async function audit(signingId, event, req, actor, extra = {}) {
  try {
    await pool.query(
      `INSERT INTO signature_audit_log (signing_id, event, actor_id, actor_name, actor_ip, actor_ua, event_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [signingId, event, req.user ? (req.user.userId ?? req.user.id ?? null) : null, actor || 'Signer',
       req.ip || req.headers['x-forwarded-for'] || null, req.headers['user-agent'] || null, JSON.stringify(extra)]);
  } catch { /* never breaks signing */ }
}

/** The fields this signer may fill (their own, plus any unassigned). */
export async function signerFields(signing, signer) {
  const { rows } = signer
    ? await pool.query(`SELECT id, field_type, page, x_ratio, y_ratio, w_ratio, h_ratio, required, label, font_size, value, filled FROM signature_fields WHERE signing_id = $1 AND (signer_id = $2 OR signer_id IS NULL) ORDER BY page, id`, [signing.id, signer.id])
    : await pool.query(`SELECT id, field_type, page, x_ratio, y_ratio, w_ratio, h_ratio, required, label, font_size, value, filled FROM signature_fields WHERE signing_id = $1 ORDER BY page, id`, [signing.id]);
  return rows;
}

/**
 * Apply a signature. Caller has already run gate(), the payment check and any
 * identity check (OTP on the link, password for a saved signature).
 *   signature: { type: 'typed'|'drawn'|'uploaded', data?: dataUrl, name?: string }
 *   initials:  same shape, optional — used for initials boxes when given
 *   fields:    [{ id, field_type, value }] from the signer
 *   method:    'link' | 'saved_signature' — recorded in the audit trail
 */
export async function applySignature({ signing, signer, fields = [], signature, initials = null, req, method = 'link' }) {
  const sigValue = signature.type === 'typed' ? String(signature.name || '').trim() : signature.data;
  const iniValue = initials ? (initials.type === 'typed' ? String(initials.name || '').trim() : initials.data) : sigValue;
  const ip = req.ip || req.headers['x-forwarded-for'] || null;
  const ua = req.headers['user-agent'] || null;

  const own = await signerFields(signing, signer);
  const ownIds = new Map(own.map(r => [r.id, r]));
  for (const f of (Array.isArray(fields) ? fields : [])) {
    const mine = f?.id != null && ownIds.get(Number(f.id));
    if (!mine) continue;
    let val = f.value;
    if (mine.field_type === 'signature') val = sigValue;            // never a client-chosen image for a signature box
    else if (mine.field_type === 'initials') val = iniValue;
    await pool.query(
      `UPDATE signature_fields SET value = $2, filled = TRUE, filled_at = NOW(), updated_at = NOW() WHERE id = $1 AND signing_id = $3`,
      [mine.id, val == null ? null : String(val).slice(0, 3_000_000), signing.id]);
  }

  if (!signer) {
    // Very old single-recipient rows (no signer row)
    await pool.query(
      `UPDATE document_signings SET status = 'signed', signed_date = CURRENT_DATE,
         signature_type = $2, signature_data = $3, typed_name = $4, signer_ip = $5, signer_ua = $6,
         is_locked = TRUE, locked_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [signing.id, signature.type, signature.type === 'typed' ? null : signature.data, signature.type === 'typed' ? sigValue : null, ip, ua]);
    await audit(signing.id, 'signed', req, signing.recipient_name, { signature_type: signature.type, method });
    try { await esign.finalizeSigning(signing.id); } catch (e) { console.error('[sign] finalize:', e.message); }
    await onSigningCompleted(signing.id).catch(() => {});
    emitEsignEvent(signing.id, 'request.completed', {});
    return { all_signed: true };
  }

  await pool.query(
    `UPDATE signature_fields SET value = $3, filled = TRUE, filled_at = NOW()
       WHERE signing_id = $1 AND signer_id = $2 AND field_type = 'signature'`, [signing.id, signer.id, sigValue]);
  await pool.query(
    `UPDATE signature_fields SET value = $3, filled = TRUE, filled_at = NOW()
       WHERE signing_id = $1 AND signer_id = $2 AND field_type = 'initials'`, [signing.id, signer.id, iniValue]);

  await pool.query(
    `UPDATE signature_signers SET status = 'signed', signed_at = NOW(), signer_ip = $2, signer_ua = $3,
       signature_type = $4, signature_data = $5, typed_name = $6, otp_code = NULL, updated_at = NOW()
     WHERE id = $1`,
    [signer.id, ip, ua, signature.type, signature.type === 'typed' ? null : signature.data, signature.type === 'typed' ? sigValue : null]);

  const counts = await recount(pool, signing.id); // CC never counts
  const allSigned = counts.allSigned;
  await pool.query(
    `UPDATE document_signings SET signed_count = $2, total_signers = $4,
       status = CASE WHEN $3 THEN 'signed' ELSE status END,
       is_locked = CASE WHEN $3 THEN TRUE ELSE is_locked END,
       locked_at = CASE WHEN $3 THEN NOW() ELSE locked_at END,
       signed_date = CASE WHEN $3 THEN CURRENT_DATE ELSE signed_date END,
       updated_at = NOW()
     WHERE id = $1`,
    [signing.id, counts.signed, allSigned, counts.total]);

  const event = method === 'saved_signature' ? 'signed_with_saved_signature' : signer.in_person ? 'signed_in_person' : 'signed';
  await audit(signing.id, event, req, signer.signer_name, { signature_type: signature.type, method, all_signed: allSigned });
  emitEsignEvent(signing.id, 'signer.signed', { signer_email: signer.signer_email, all_signed: allSigned });

  if (allSigned) {
    try { await esign.finalizeSigning(signing.id); } catch (e) { console.error('[sign] finalize:', e.message); }
    await onSigningCompleted(signing.id).catch(e => console.error('[sign] completed hook:', e.message));
    emitEsignEvent(signing.id, 'request.completed', {});
  } else if (signing.signing_mode === 'sequential') {
    const { rows: next } = await pool.query(
      `SELECT * FROM signature_signers WHERE signing_id = $1 AND role <> 'cc' AND status = 'pending' ORDER BY signing_order LIMIT 1`,
      [signing.id]);
    if (next[0]) {
      try {
        await sendSigningInvite(next[0].signer_email, {
          signerName: next[0].signer_name, documentTitle: signing.title, token: next[0].sign_token,
          message: signing.message, expiryDate: signing.expiry_date, companyId: signing.company_id,
        });
      } catch (e) { console.error('[sign] next-invite:', e.message); }
      await pool.query(`UPDATE signature_signers SET status = 'otp_sent' WHERE id = $1`, [next[0].id]).catch(() => {});
      await notifyInternalSigner(signing, next[0]);
    }
  }
  return { all_signed: allSigned };
}

export async function declineSigning({ signing, signer, reason, req }) {
  const why = String(reason || '').slice(0, 1000);
  if (signer) {
    await pool.query(`UPDATE signature_signers SET status='declined', decline_reason=$2, updated_at=NOW() WHERE id=$1`, [signer.id, why || 'Declined']);
  }
  const who = signer?.signer_name || signing.recipient_name || 'Signer';
  await pool.query(`UPDATE document_signings SET status='declined', declined_reason=$2, updated_at=NOW() WHERE id=$1`,
    [signing.id, `${who} declined${why ? `: ${why}` : ''}`]);
  await audit(signing.id, 'declined', req, who, { reason: why });
  emitEsignEvent(signing.id, 'request.declined', { by: signer?.signer_email || signing.recipient_email, reason: why });
  await onSigningDeclined(signing.id, who, why).catch(() => {});
}
