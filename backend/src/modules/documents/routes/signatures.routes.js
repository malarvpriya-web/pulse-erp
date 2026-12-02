/**
 * signatures.routes.js — e-Signatures (Sign & Send), authenticated API.
 *
 * Rebuilt 26–27 Nov 26 after the module audit. Before this, any logged-in user
 * could read any request by id (including every signer's private link token
 * and live OTP code), sign it AS the recipient ("Quick Sign"), edit fields,
 * delete any company's templates and webhooks, and make the server call any
 * URL. Now:
 *   · who may see / manage a request is decided in esignCore.js (company +
 *     raised-by / addressed-to; super_admin & admin see all of their company);
 *   · every route needs a `documents` permission (view to read, add to raise);
 *   · webhooks are admin-only and must point at a public https address;
 *   · nobody signs here. A person signs only through their own link
 *     (/sign/:token), which they open from "Waiting for me" via /:id/my-link,
 *     so OTP, turn order and expiry always apply. "Quick Sign", the internal
 *     OTP routes and the internal decline are gone;
 *   · tokens / OTP codes / signature images are never returned.
 * Every state change is written to signature_audit_log.
 */
import { Router } from 'express';
import multer from 'multer';
import pool from '../../shared/db.js';
import * as esign from '../../../services/esign.service.js';
import { emitEsignEvent } from '../../../services/esignWebhook.service.js';
import { sendSigningInvite, sendSigningReminder } from '../../../utils/mailer.js';
import { requirePermission } from '../../../middlewares/auth.middleware.js';
import bcrypt from 'bcryptjs';
import { dbRateLimit } from '../../../middlewares/rateLimit.js';
import { encrypt, decryptStrict } from '../../integrations/integrationConfig.js';
import { gate, applySignature, declineSigning, signerFields } from '../signCore.js';
import { companyOf } from '../../../shared/scope.js';
import {
  hasTenant, isSignAdmin, canManage, loadSigning, visibleSql, cleanSigning, cleanSigner,
  myEmails, audit, recount, createSigning, ensureSignatureFields, buildFromRecord,
  LINK_TYPES, linkTypeList, searchLinkTargets, describeLink, STATUSES, OPEN_STATUSES,
  newToken, userIdOf, userNameOf, employeeIdOf, assertPublicUrl, onSigningCompleted, notifyInternalSigner,
} from '../esignCore.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const view = requirePermission('documents', 'view');
const add  = requirePermission('documents', 'add');

const safe = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    if (e.status) return res.status(e.status).json({ success: false, error: e.message });
    console.error('[signatures]', e.message);
    res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
  }
};
const notFound = res => res.status(404).json({ success: false, error: 'Not found' });
const bad = (res, msg, status = 400) => res.status(status).json({ success: false, error: msg });
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const parseJson = (v, d) => { if (v == null || v === '') return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return d; } };
const FIELD_TYPES = ['signature', 'initials', 'date', 'text', 'name', 'email', 'company', 'title', 'checkbox'];
const ROLES = ['signer', 'witness', 'cc'];
const ratio = v => { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null; };
export const DOC_TYPES = [
  'Offer Letter', 'Employment Contract', 'NDA', 'Policy Acknowledgement', 'Appraisal Letter',
  'Relieving Letter', 'Salary Revision Letter', 'Purchase Order', 'Service Contract', 'AMC Contract',
  'FAT Certificate', 'SAT Certificate', 'Commissioning Report', 'ECN Approval', 'BOM Approval',
  'Customer Acceptance', 'Other',
];

router.use((req, res, next) => hasTenant(req) ? next()
  : res.status(403).json({ success: false, error: 'No company is assigned to this login.' }));

/** Expire requests past their date (cheap; also done hourly by the cron). */
async function expireDue(cid) {
  await pool.query(
    `UPDATE document_signings SET status = 'expired', updated_at = NOW()
      WHERE status IN ('pending','sent') AND expiry_date IS NOT NULL AND expiry_date < CURRENT_DATE
        AND ($1::int IS NULL OR company_id = $1::int)`, [cid]).catch(() => {});
}

/** Has any (non-CC) signer already signed? Then the document can no longer change. */
async function anySigned(id) {
  const { rows: [r] } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM signature_signers WHERE signing_id = $1 AND status = 'signed'`, [id]);
  return r.n > 0;
}

async function syncCounts(id) {
  const c = await recount(pool, id);
  await pool.query(`UPDATE document_signings SET total_signers = $2, signed_count = $3, updated_at = NOW() WHERE id = $1`,
    [id, c.total, c.signed]);
  return c;
}

/* ══════════════════════════════════════════════════════════════════════════
   META + PICKERS
   ══════════════════════════════════════════════════════════════════════════ */
router.get('/meta', view, safe(async (req, res) => {
  res.json({
    success: true,
    data: { link_types: linkTypeList(), doc_types: DOC_TYPES, statuses: STATUSES, is_admin: isSignAdmin(req) },
  });
}));

/** Records a request can be linked to — the picker lists them (opens on click). */
router.get('/link-targets', view, safe(async (req, res) => {
  const { type, q = '', id } = req.query;
  if (!LINK_TYPES[type]) return bad(res, 'Unknown record type');
  res.json({ success: true, data: await searchLinkTargets(req, type, String(q).slice(0, 80), id) });
}));

/* ══════════════════════════════════════════════════════════════════════════
   MY SAVED SIGNATURE (owner 27 Nov 26: "create a signature once, store it,
   click insert when asked to sign"). One per login, stored ENCRYPTED. Only
   its owner can read it. Using it to sign needs the password again.
   ══════════════════════════════════════════════════════════════════════════ */
const SIG_TYPES = ['typed', 'drawn', 'uploaded'];
const IMG = /^data:image\/(png|jpe?g);base64,[A-Za-z0-9+/=]+$/;
function cleanSig(type, value, what) {
  if (!SIG_TYPES.includes(type)) throw Object.assign(new Error(`Choose how to make your ${what}: type, draw or upload.`), { status: 400 });
  if (type === 'typed') {
    const v = String(value || '').trim();
    if (!v || v.length > 80) throw Object.assign(new Error(`Type your ${what} (up to 80 characters).`), { status: 400 });
    return v;
  }
  const v = String(value || '');
  if (!IMG.test(v)) throw Object.assign(new Error(`Your ${what} must be a PNG or JPG image.`), { status: 400 });
  if (v.length > 700_000) throw Object.assign(new Error(`The ${what} image is too large (keep it under 500 KB).`), { status: 413 });
  return v;
}
async function loadMySignature(userId) {
  const { rows: [r] } = await pool.query(`SELECT * FROM user_signatures WHERE user_id = $1`, [userId]);
  if (!r) return null;
  const p = decryptStrict(r.payload_enc);
  return { signature_type: r.signature_type, signature: p.signature, initials_type: r.initials_type, initials: p.initials ?? null, updated_at: r.updated_at };
}

router.get('/my-signature', safe(async (req, res) => {
  const mine = await loadMySignature(userIdOf(req));
  res.json({ success: true, data: mine });
}));

router.put('/my-signature', safe(async (req, res) => {
  const b = req.body || {};
  const signature = cleanSig(b.signature_type, b.signature, 'signature');
  const hasInitials = b.initials_type && b.initials;
  const initials = hasInitials ? cleanSig(b.initials_type, b.initials, 'initials') : null;
  await pool.query(
    `INSERT INTO user_signatures (user_id, company_id, signature_type, initials_type, payload_enc)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (user_id) DO UPDATE SET company_id = EXCLUDED.company_id, signature_type = EXCLUDED.signature_type,
       initials_type = EXCLUDED.initials_type, payload_enc = EXCLUDED.payload_enc, updated_at = NOW()`,
    [userIdOf(req), companyOf(req), b.signature_type, hasInitials ? b.initials_type : null, encrypt({ signature, initials })]);
  res.json({ success: true, data: await loadMySignature(userIdOf(req)) });
}));

/* What is waiting for MY signature — every role (security / store keeper hold
   no documents permission but can still be asked to sign). */
router.get('/my-waiting', safe(async (req, res) => {
  const emails = await myEmails(req);
  if (!emails.length) return res.json({ success: true, data: [] });
  await expireDue(companyOf(req));
  const { rows } = await pool.query(
    `SELECT s.id, s.title, s.doc_type, s.status, s.sent_date, s.expiry_date, s.signing_mode, s.recipient_name,
            ss.id AS signer_id, ss.status AS my_status, ss.signing_order,
            COALESCE(u.name, e.name) AS raised_by_name,
            NOT EXISTS (SELECT 1 FROM signature_signers o WHERE o.signing_id = s.id AND o.role <> 'cc'
                          AND o.signing_order < ss.signing_order AND o.status <> 'signed') AS my_turn
       FROM document_signings s
       JOIN signature_signers ss ON ss.signing_id = s.id AND ss.role <> 'cc' AND LOWER(ss.signer_email) = ANY($1::text[])
       LEFT JOIN users u ON u.id = s.created_by_user_id LEFT JOIN employees e ON e.id = s.created_by
      WHERE ($2::int IS NULL OR s.company_id = $2::int)
        AND ((s.status = 'sent' AND ss.status IN ('pending','otp_sent'))
             OR (ss.status = 'signed' AND ss.signed_at > NOW() - INTERVAL '30 days'))
      ORDER BY (ss.status = 'signed'), s.sent_date DESC NULLS LAST, s.id DESC LIMIT 200`,
    [emails, companyOf(req)]);
  res.json({ success: true, data: rows.map(r => ({ ...r, my_turn: r.signing_mode !== 'sequential' || r.my_turn })) });
}));

router.delete('/my-signature', safe(async (req, res) => {
  await pool.query(`DELETE FROM user_signatures WHERE user_id = $1`, [userIdOf(req)]);
  res.json({ success: true });
}));

/* ══════════════════════════════════════════════════════════════════════════
   LIST
   ══════════════════════════════════════════════════════════════════════════ */
router.get('/', view, safe(async (req, res) => {
  const { status, doc_type, linked_entity_type, linked_entity_id, from, to, q, view: mode, limit = 500 } = req.query;
  await expireDue(companyOf(req));
  const v = await visibleSql(req, 1);
  const params = [...v.params];
  let i = params.length + 1;
  let sql = `SELECT s.* FROM document_signings s WHERE ${v.sql}`;
  const emails = await myEmails(req);

  if (mode === 'waiting') {
    sql += ` AND s.status = 'sent' AND EXISTS (SELECT 1 FROM signature_signers ss WHERE ss.signing_id = s.id
               AND ss.role <> 'cc' AND ss.status IN ('pending','otp_sent') AND LOWER(ss.signer_email) = ANY($${i}::text[]))`;
    params.push(emails); i++;
  } else if (mode === 'mine') {
    sql += ` AND (s.created_by_user_id = $${i}::int OR ($${i + 1}::int IS NOT NULL AND s.created_by = $${i + 1}::int))`;
    params.push(userIdOf(req), employeeIdOf(req)); i += 2;
  }
  if (status)             { sql += ` AND s.status = $${i++}`; params.push(status); }
  if (doc_type)           { sql += ` AND s.doc_type = $${i++}`; params.push(doc_type); }
  if (linked_entity_type) { sql += ` AND s.linked_entity_type = $${i++}`; params.push(linked_entity_type); }
  if (linked_entity_id)   { sql += ` AND s.linked_entity_id = $${i++}`; params.push(String(linked_entity_id)); }
  if (from)               { sql += ` AND s.created_at::date >= $${i++}::date`; params.push(from); }
  if (to)                 { sql += ` AND s.created_at::date <= $${i++}::date`; params.push(to); }
  if (q) {
    sql += ` AND (s.title ILIKE $${i} OR s.recipient_name ILIKE $${i} OR s.recipient_email ILIKE $${i} OR s.doc_type ILIKE $${i})`;
    params.push(`%${String(q).slice(0, 80)}%`); i++;
  }
  sql += ` ORDER BY s.created_at DESC LIMIT $${i}`;
  params.push(Math.min(parseInt(limit, 10) || 500, 1000));
  const { rows } = await pool.query(sql, params);

  // Signers of these rows (names / states only) + who raised them.
  const ids = rows.map(r => r.id);
  const { rows: signers } = ids.length ? await pool.query(
    `SELECT id, signing_id, signer_name, signer_email, role, status, signing_order FROM signature_signers
      WHERE signing_id = ANY($1::int[]) ORDER BY signing_order, id`, [ids]) : { rows: [] };
  const { rows: raisers } = ids.length ? await pool.query(
    `SELECT s.id, COALESCE(u.name, e.name) AS raised_by_name FROM document_signings s
       LEFT JOIN users u ON u.id = s.created_by_user_id LEFT JOIN employees e ON e.id = s.created_by
      WHERE s.id = ANY($1::int[])`, [ids]) : { rows: [] };
  const raisedBy = Object.fromEntries(raisers.map(r => [r.id, r.raised_by_name]));

  const data = rows.map(r => {
    const mine = signers.filter(x => x.signing_id === r.id);
    const counting = mine.filter(x => x.role !== 'cc');
    const firstOpen = counting.find(x => x.status !== 'signed');
    const me = counting.find(x => emails.includes(String(x.signer_email).toLowerCase()) && x.status !== 'signed' && x.status !== 'declined');
    return {
      ...cleanSigning(r),
      raised_by_name: raisedBy[r.id] || null,
      signers: mine.map(({ signing_id, ...x }) => x),
      can_manage: canManage(req, r),
      waiting_for_me: r.status === 'sent' && !!me,
      my_turn: r.status === 'sent' && !!me && (r.signing_mode !== 'sequential' || firstOpen?.id === me.id),
    };
  });
  res.json({ success: true, data });
}));

/* All requests linked to one record (ECN, PO, offer …) — shown on that record. */
router.get('/workflow/:type/:id', view, safe(async (req, res) => {
  const v = await visibleSql(req, 3);
  const { rows } = await pool.query(
    `SELECT s.* FROM document_signings s
      WHERE s.linked_entity_type = $1 AND s.linked_entity_id = $2 AND ${v.sql}
      ORDER BY s.created_at DESC`,
    [req.params.type, String(req.params.id), ...v.params]);
  res.json({ success: true, data: rows.map(r => ({ ...cleanSigning(r), can_manage: canManage(req, r) })) });
}));

/* ══════════════════════════════════════════════════════════════════════════
   TEMPLATES (company's own)
   ══════════════════════════════════════════════════════════════════════════ */
async function loadTemplate(req, id, { manage = false } = {}) {
  if (!/^\d+$/.test(String(id))) return null;
  const { rows: [t] } = await pool.query(
    `SELECT * FROM signature_templates WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2::int)`,
    [id, companyOf(req)]);
  if (!t) return null;
  if (manage && !isSignAdmin(req) && Number(t.created_by) !== Number(userIdOf(req))) return null;
  return t;
}
const cleanFields = (list) => (Array.isArray(list) ? list : []).filter(f => FIELD_TYPES.includes(f?.field_type)).map(f => ({
  field_type: f.field_type, page: Math.max(1, parseInt(f.page, 10) || 1),
  x_ratio: ratio(f.x_ratio) ?? 0.1, y_ratio: ratio(f.y_ratio) ?? 0.8,
  w_ratio: ratio(f.w_ratio) || 0.2, h_ratio: ratio(f.h_ratio) || 0.05,
  required: f.required !== false, label: f.label ? String(f.label).slice(0, 120) : null,
  font_size: Math.min(36, Math.max(6, parseInt(f.font_size, 10) || 12)),
  signer_order: Math.max(1, parseInt(f.signer_order ?? f.signer_ref, 10) || 1),
}));

router.get('/templates', view, safe(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT t.*, u.name AS created_by_display FROM signature_templates t LEFT JOIN users u ON u.id = t.created_by
      WHERE t.deleted_at IS NULL AND ($1::int IS NULL OR t.company_id = $1::int) ORDER BY t.created_at DESC`,
    [companyOf(req)]);
  res.json({ success: true, data: rows.map(t => ({ ...t, can_manage: isSignAdmin(req) || Number(t.created_by) === Number(userIdOf(req)) })) });
}));

router.post('/templates', upload.single('file'), add, safe(async (req, res) => {
  const { name, description, doc_type = 'Other', message, expiry_days = 14, require_otp = false, fields_json } = req.body;
  if (!name?.trim()) return bad(res, 'Template name is required');
  if (!req.file) return bad(res, 'Choose the PDF for this template');
  if (req.file.mimetype !== 'application/pdf') return bad(res, 'Only PDF documents can be used as templates.', 415);
  const pages = await esign.pdfPageCount(req.file.buffer);
  if (!pages) return bad(res, 'Unable to read the PDF. It may be corrupt or encrypted.');
  const { relPath } = esign.saveBuffer(req.file.buffer, 'pdf');
  const { rows: [t] } = await pool.query(
    `INSERT INTO signature_templates
       (name, description, doc_type, source_file_path, source_file_name, source_mime, page_count,
        fields_json, roles_json, message, expiry_days, require_otp, created_by, created_by_name, company_id)
     VALUES ($1,$2,$3,$4,$5,'application/pdf',$6,$7,'[]',$8,$9,$10,$11,$12,$13) RETURNING *`,
    [name.trim(), description || null, doc_type, relPath, req.file.originalname, pages,
     JSON.stringify(cleanFields(parseJson(fields_json, []))), message || null, parseInt(expiry_days, 10) || 14,
     require_otp === true || require_otp === 'true', userIdOf(req), userNameOf(req), companyOf(req)]);
  res.status(201).json({ success: true, data: t });
}));

/* Edit a template — name, wording, defaults and the field layout. */
router.put('/templates/:tid', add, safe(async (req, res) => {
  const t = await loadTemplate(req, req.params.tid, { manage: true });
  if (!t) return notFound(res);
  const b = req.body || {};
  const { rows: [u] } = await pool.query(
    `UPDATE signature_templates SET
       name = COALESCE($2, name), description = $3, doc_type = COALESCE($4, doc_type), message = $5,
       expiry_days = COALESCE($6, expiry_days), require_otp = COALESCE($7, require_otp),
       fields_json = COALESCE($8::jsonb, fields_json), updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [t.id, b.name?.trim() || null, b.description ?? t.description, b.doc_type || null, b.message ?? t.message,
     b.expiry_days != null ? parseInt(b.expiry_days, 10) || 14 : null,
     typeof b.require_otp === 'boolean' ? b.require_otp : null,
     b.fields !== undefined ? JSON.stringify(cleanFields(b.fields)) : null]);
  res.json({ success: true, data: u });
}));

router.get('/templates/:tid/source', view, safe(async (req, res) => {
  const t = await loadTemplate(req, req.params.tid);
  const buf = t?.source_file_path ? esign.readFile(t.source_file_path) : null;
  if (!buf) return notFound(res);
  res.setHeader('Content-Type', 'application/pdf');
  res.send(buf);
}));

router.delete('/templates/:tid', add, safe(async (req, res) => {
  const t = await loadTemplate(req, req.params.tid, { manage: true });
  if (!t) return notFound(res);
  await pool.query(`UPDATE signature_templates SET deleted_at = NOW() WHERE id = $1`, [t.id]);
  res.json({ success: true });
}));

/** Copy a template's layout onto a request (fields go to signer #1 unless numbered). */
async function applyTemplateFields(signing, tpl) {
  const { rows: signers } = await pool.query(
    `SELECT id, signing_order FROM signature_signers WHERE signing_id = $1 ORDER BY signing_order, id`, [signing.id]);
  const byOrder = new Map(signers.map(s => [s.signing_order, s.id]));
  for (const f of cleanFields(tpl.fields_json)) {
    await pool.query(
      `INSERT INTO signature_fields (signing_id, signer_id, field_type, page, x_ratio, y_ratio, w_ratio, h_ratio, required, label, font_size, company_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [signing.id, byOrder.get(f.signer_order) ?? signers[0]?.id ?? null, f.field_type, Math.min(f.page, signing.page_count || f.page),
       f.x_ratio, f.y_ratio, f.w_ratio, f.h_ratio, f.required, f.label, f.font_size, signing.company_id]);
  }
}

router.post('/templates/:tid/use', add, safe(async (req, res) => {
  const tpl = await loadTemplate(req, req.params.tid);
  if (!tpl) return notFound(res);
  const b = req.body || {};
  if (!b.title?.trim() || !b.recipient_name?.trim() || !EMAIL.test(b.recipient_email || '')) {
    return bad(res, 'Title, recipient name and a valid recipient e-mail are required');
  }
  const pdf = tpl.source_file_path ? esign.readFile(tpl.source_file_path) : null;
  const expiry = b.expiry_date || new Date(Date.now() + (tpl.expiry_days || 14) * 86400000).toISOString().slice(0, 10);
  const signing = await createSigning(pool, req, {
    ...b, doc_type: b.doc_type || tpl.doc_type, message: b.message ?? tpl.message, require_otp: b.require_otp ?? tpl.require_otp,
    expiry_date: expiry, template_id: tpl.id, pdf, pdf_name: tpl.source_file_name,
  });
  await applyTemplateFields(signing, tpl);
  await audit(signing.id, 'created_from_template', req, { template_id: tpl.id });
  res.status(201).json({ success: true, data: cleanSigning(signing) });
}));

/* ══════════════════════════════════════════════════════════════════════════
   BULK SEND — one template → many recipients, each their own request + link
   ══════════════════════════════════════════════════════════════════════════ */
router.post('/bulk', add, safe(async (req, res) => {
  const { template_id, recipients = [], message, require_otp, auto_reminder, reminder_interval_days, max_reminders, expiry_date } = req.body || {};
  const tpl = await loadTemplate(req, template_id);
  if (!tpl) return bad(res, 'Choose a template', 404);
  const clean = (Array.isArray(recipients) ? recipients : [])
    .map(r => ({ name: String(r?.name || '').trim(), email: String(r?.email || '').trim(), phone: String(r?.phone || '').trim() || null }))
    .filter(r => r.name && EMAIL.test(r.email));
  if (!clean.length) return bad(res, 'Add at least one recipient line: Name, e-mail');
  if (clean.length > 200) return bad(res, 'Bulk send is limited to 200 recipients at a time');

  const batchId = newToken().slice(0, 24);
  const pdf = tpl.source_file_path ? esign.readFile(tpl.source_file_path) : null;
  const created = [];
  for (const r of clean) {
    const signing = await createSigning(pool, req, {
      title: `${tpl.name} — ${r.name}`, doc_type: tpl.doc_type, recipient_name: r.name, recipient_email: r.email,
      recipient_phone: r.phone, message: message || tpl.message, require_otp: require_otp ?? tpl.require_otp,
      auto_reminder, reminder_interval_days, max_reminders, expiry_date, template_id: tpl.id, bulk_batch_id: batchId,
      pdf, pdf_name: tpl.source_file_name,
    });
    await applyTemplateFields(signing, tpl);
    const out = await dispatch(req, signing);
    created.push({ signing_id: signing.id, email: r.email, sent: out.results.some(x => x.sent) });
  }
  res.status(201).json({ success: true, batch_id: batchId, count: created.length, created });
}));

/* ══════════════════════════════════════════════════════════════════════════
   WEBHOOKS — admin only, own company, public https URLs only
   ══════════════════════════════════════════════════════════════════════════ */
const adminOnly = (req, res, next) => isSignAdmin(req) ? next()
  : res.status(403).json({ success: false, error: 'Only an admin can manage signing webhooks.' });
const WEBHOOK_EVENTS = ['all', 'request.sent', 'signer.signed', 'request.completed', 'request.declined', 'request.revoked', 'signer.delegated', 'payment.captured'];
const cleanEvents = (ev) => { const l = (Array.isArray(ev) ? ev : ['all']).filter(e => WEBHOOK_EVENTS.includes(e)); return l.length ? l : ['all']; };
async function loadHook(req, id) {
  if (!/^\d+$/.test(String(id))) return null;
  const { rows: [w] } = await pool.query(`SELECT * FROM esign_webhooks WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2::int`, [id, companyOf(req)]);
  return w || null;
}

router.get('/webhooks', adminOnly, safe(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, url, events, active, description, last_status, last_delivered_at, failure_count, created_at
       FROM esign_webhooks WHERE company_id IS NOT DISTINCT FROM $1::int ORDER BY created_at DESC`, [companyOf(req)]);
  res.json({ success: true, data: rows });
}));

router.post('/webhooks', adminOnly, safe(async (req, res) => {
  const { url, events, description } = req.body || {};
  const clean = await assertPublicUrl(String(url || '').trim());
  const secret = newToken().slice(0, 48);
  const { rows: [w] } = await pool.query(
    `INSERT INTO esign_webhooks (company_id, url, secret, events, description, created_by)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, url, events, active, description, secret, created_at`,
    [companyOf(req), clean, secret, JSON.stringify(cleanEvents(events)), description || null, userIdOf(req)]);
  res.status(201).json({ success: true, data: w }); // secret shown once
}));

router.put('/webhooks/:id', adminOnly, safe(async (req, res) => {
  const w = await loadHook(req, req.params.id);
  if (!w) return notFound(res);
  const { url, events, active, description } = req.body || {};
  const clean = url ? await assertPublicUrl(String(url).trim()) : null;
  const { rows: [u] } = await pool.query(
    `UPDATE esign_webhooks SET url = COALESCE($2, url), events = COALESCE($3::jsonb, events),
       active = COALESCE($4, active), description = COALESCE($5, description), updated_at = NOW()
     WHERE id = $1 RETURNING id, url, events, active, description`,
    [w.id, clean, events ? JSON.stringify(cleanEvents(events)) : null, typeof active === 'boolean' ? active : null, description ?? null]);
  res.json({ success: true, data: u });
}));

router.delete('/webhooks/:id', adminOnly, safe(async (req, res) => {
  const w = await loadHook(req, req.params.id);
  if (!w) return notFound(res);
  await pool.query(`DELETE FROM esign_webhook_deliveries WHERE webhook_id = $1`, [w.id]).catch(() => {});
  await pool.query(`DELETE FROM esign_webhooks WHERE id = $1`, [w.id]);
  res.json({ success: true });
}));

router.post('/webhooks/:id/test', adminOnly, safe(async (req, res) => {
  const w = await loadHook(req, req.params.id);
  if (!w) return notFound(res);
  await assertPublicUrl(w.url);
  const crypto = await import('crypto');
  const body = JSON.stringify({ event: 'ping', occurred_at: new Date().toISOString(), data: { message: 'Test event from Pulse Sign' } });
  let status = null, ok = false, error = null;
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(w.url, {
      method: 'POST', redirect: 'manual', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'X-Pulse-Event': 'ping',
        'X-Pulse-Signature': crypto.createHmac('sha256', w.secret || '').update(body).digest('hex') },
      body,
    });
    status = r.status; ok = r.ok;
  } catch (e) { error = e.name === 'AbortError' ? 'timeout' : e.message; }
  finally { clearTimeout(timer); }
  await pool.query(`INSERT INTO esign_webhook_deliveries (webhook_id, event, response_status, success, error) VALUES ($1,'ping',$2,$3,$4)`,
    [w.id, status, ok, error]).catch(() => {});
  res.json({ success: ok, status, error });
}));

/* ══════════════════════════════════════════════════════════════════════════
   CREATE
   ══════════════════════════════════════════════════════════════════════════ */
async function validateLink(req, b) {
  if (!b.linked_entity_type) return { linked_entity_type: null, linked_entity_id: null };
  if (!LINK_TYPES[b.linked_entity_type]) throw Object.assign(new Error('Unknown record type'), { status: 400 });
  if (b.linked_entity_id == null || b.linked_entity_id === '') throw Object.assign(new Error('Choose the record to link'), { status: 400 });
  const hit = await describeLink(req, b.linked_entity_type, b.linked_entity_id);
  if (!hit) throw Object.assign(new Error('The linked record was not found in your company'), { status: 400 });
  return { linked_entity_type: b.linked_entity_type, linked_entity_id: String(b.linked_entity_id) };
}

async function addSigners(signing, list) {
  let order = 2;
  for (const s of (Array.isArray(list) ? list : [])) {
    const name = String(s?.signer_name ?? s?.name ?? '').trim();
    const email = String(s?.signer_email ?? s?.email ?? '').trim();
    if (!name || !EMAIL.test(email)) continue;
    const role = ROLES.includes(s.role) ? s.role : 'signer';
    const phone = (s.signer_phone ?? s.phone) || null;
    await pool.query(
      `INSERT INTO signature_signers (signing_id, signer_name, signer_email, signer_phone, signing_order, role, sign_token, status, otp_channel, company_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9)`,
      [signing.id, name, email, phone, Math.max(2, parseInt(s.signing_order ?? s.order, 10) || order), role, newToken(), phone ? 'sms' : 'email', signing.company_id]);
    order++;
  }
  return syncCounts(signing.id);
}

router.post('/', upload.single('file'), add, safe(async (req, res) => {
  const b = req.body || {};
  if (!b.title?.trim() || !b.recipient_name?.trim()) return bad(res, 'Title and recipient name are required');
  if (!EMAIL.test(String(b.recipient_email || '').trim())) return bad(res, 'Enter a valid recipient e-mail');
  if (b.expiry_date && b.expiry_date < new Date().toISOString().slice(0, 10)) return bad(res, 'Expiry date cannot be in the past');
  if (req.file && req.file.mimetype !== 'application/pdf') return bad(res, 'Only PDF documents can be signed. Convert the file to PDF first.', 415);
  const link = await validateLink(req, b);
  const signing = await createSigning(pool, req, { ...b, ...link, pdf: req.file?.buffer || null, pdf_name: req.file?.originalname });
  await addSigners(signing, parseJson(b.signers_json ?? b.signers, []));
  await audit(signing.id, 'created', req, { title: signing.title, recipient_email: signing.recipient_email, linked: link });
  res.status(201).json({ success: true, data: cleanSigning(signing) });
}));

/**
 * From a record Pulse can render itself (offer letter, joining letters, PO):
 * builds the PDF, creates the request linked to the record and — unless
 * send=false — sends it at once (signature box placed automatically).
 */
router.post('/from-record', add, safe(async (req, res) => {
  const { entity_type, entity_id, letter_type, send = true } = req.body || {};
  if (!LINK_TYPES[entity_type]?.generated) return bad(res, 'Pulse cannot build this document. Upload it on Sign & Send instead.');
  const open = await pool.query(
    `SELECT id FROM document_signings WHERE company_id IS NOT DISTINCT FROM $1::int AND linked_entity_type = $2
        AND linked_entity_id = $3 AND COALESCE(letter_type,'') = COALESCE($4,'') AND status IN ('pending','sent') LIMIT 1`,
    [companyOf(req), entity_type, String(entity_id), letter_type || null]);
  if (open.rows[0]) return bad(res, `This document is already out for signature (request #${open.rows[0].id}). Revoke it first to send a new one.`, 409);
  const built = await buildFromRecord(req, { entity_type, entity_id, letter_type });
  const signing = await createSigning(pool, req, { ...built, linked_entity_type: entity_type, linked_entity_id: entity_id });
  await audit(signing.id, 'created_from_record', req, { entity_type, entity_id, letter_type: letter_type || null });
  let out = null;
  if (send !== false && send !== 'false') out = await dispatch(req, signing);
  const { rows: [fresh] } = await pool.query(`SELECT * FROM document_signings WHERE id = $1`, [signing.id]);
  res.status(201).json({ success: true, data: cleanSigning(fresh), sent: out?.results || [] });
}));

/* ══════════════════════════════════════════════════════════════════════════
   ONE REQUEST
   ══════════════════════════════════════════════════════════════════════════ */
router.get('/:id', view, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  const emails = await myEmails(req);
  const [{ rows: signers }, { rows: trail }, { rows: atts }, { rows: [fc] }, { rows: [rb] }] = await Promise.all([
    pool.query(`SELECT * FROM signature_signers WHERE signing_id = $1 ORDER BY signing_order, id`, [s.id]),
    pool.query(`SELECT id, event, actor_name, actor_ip, occurred_at, event_data FROM signature_audit_log WHERE signing_id = $1 ORDER BY occurred_at`, [s.id]),
    pool.query(`SELECT id, signer_id, file_name, mime, size_bytes, uploaded_by_name, created_at FROM signature_attachments WHERE signing_id = $1 ORDER BY created_at`, [s.id]),
    pool.query(`SELECT COUNT(*)::int AS n FROM signature_fields WHERE signing_id = $1`, [s.id]),
    pool.query(`SELECT COALESCE(u.name, e.name) AS name FROM document_signings d LEFT JOIN users u ON u.id = d.created_by_user_id
                  LEFT JOIN employees e ON e.id = d.created_by WHERE d.id = $1`, [s.id]),
  ]);
  const link = s.linked_entity_type ? await describeLink(req, s.linked_entity_type, s.linked_entity_id).catch(() => null) : null;
  const counting = signers.filter(x => x.role !== 'cc');
  const firstOpen = counting.find(x => x.status !== 'signed');
  const me = counting.find(x => emails.includes(String(x.signer_email).toLowerCase()) && !['signed', 'declined'].includes(x.status));
  await audit(s.id, 'viewed', req);
  res.json({
    success: true,
    data: {
      ...cleanSigning(s),
      raised_by_name: rb?.name || null,
      linked_label: link?.label || null,
      signers: signers.map(cleanSigner),
      audit_trail: trail,
      attachments: atts,
      field_count: fc.n,
      can_manage: canManage(req, s),
      editable: canManage(req, s) && OPEN_STATUSES.includes(s.status) && !s.is_locked,
      waiting_for_me: s.status === 'sent' && !!me,
      my_turn: s.status === 'sent' && !!me && (s.signing_mode !== 'sequential' || firstOpen?.id === me.id),
    },
  });
}));

/* Edit everything that has not been signed yet. */
router.put('/:id', add, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id, { manage: true });
  if (!s) return notFound(res);
  if (s.is_locked || !OPEN_STATUSES.includes(s.status)) return bad(res, `A ${s.status} request cannot be edited.`, 409);
  const b = req.body || {};
  const signedAny = await anySigned(s.id);
  if (b.recipient_email !== undefined && !EMAIL.test(String(b.recipient_email).trim())) return bad(res, 'Enter a valid recipient e-mail');
  if (b.title !== undefined && !String(b.title).trim()) return bad(res, 'Title cannot be empty');
  if (b.expiry_date && b.expiry_date < new Date().toISOString().slice(0, 10)) return bad(res, 'Expiry date cannot be in the past');
  if (b.signing_mode && signedAny && b.signing_mode !== s.signing_mode) return bad(res, 'Signing order cannot change once someone has signed.', 409);
  if (b.payment_required !== undefined && s.payment_status === 'paid') return bad(res, 'Payment has been collected; payment settings are locked.', 409);
  const link = b.linked_entity_type !== undefined ? await validateLink(req, b) : null;

  const { rows: [u] } = await pool.query(
    `UPDATE document_signings SET
       title = COALESCE($2, title), doc_type = COALESCE($3, doc_type), message = CASE WHEN $4::boolean THEN $5 ELSE message END,
       expiry_date = CASE WHEN $6::boolean THEN $7::date ELSE expiry_date END,
       require_otp = COALESCE($8, require_otp), auto_reminder = COALESCE($9, auto_reminder),
       reminder_interval_days = COALESCE($10, reminder_interval_days), max_reminders = COALESCE($11, max_reminders),
       payment_required = COALESCE($12, payment_required),
       payment_amount = CASE WHEN $12 IS NULL THEN payment_amount WHEN $12 THEN $13 ELSE NULL END,
       payment_currency = COALESCE($14, payment_currency), payment_note = COALESCE($15, payment_note),
       payment_status = CASE WHEN $12 IS NULL THEN payment_status WHEN $12 THEN 'pending' ELSE 'none' END,
       signing_mode = COALESCE($16, signing_mode),
       linked_entity_type = CASE WHEN $17::boolean THEN $18 ELSE linked_entity_type END,
       workflow_type      = CASE WHEN $17::boolean THEN $18 ELSE workflow_type END,
       linked_entity_id   = CASE WHEN $17::boolean THEN $19 ELSE linked_entity_id END,
       recipient_name  = COALESCE($20, recipient_name), recipient_email = COALESCE($21, recipient_email),
       recipient_phone = CASE WHEN $22::boolean THEN $23 ELSE recipient_phone END,
       updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [s.id, b.title?.trim() || null, b.doc_type || null, b.message !== undefined, b.message || null,
     b.expiry_date !== undefined, b.expiry_date || null,
     typeof b.require_otp === 'boolean' ? b.require_otp : null, typeof b.auto_reminder === 'boolean' ? b.auto_reminder : null,
     b.reminder_interval_days != null ? Math.max(1, parseInt(b.reminder_interval_days, 10) || 3) : null,
     b.max_reminders != null ? Math.max(1, parseInt(b.max_reminders, 10) || 3) : null,
     typeof b.payment_required === 'boolean' ? b.payment_required : null,
     b.payment_amount ? Number(b.payment_amount) : null, b.payment_currency || null, b.payment_note ?? null,
     ['parallel', 'sequential'].includes(b.signing_mode) ? b.signing_mode : null,
     !!link, link?.linked_entity_type ?? null, link?.linked_entity_id ?? null,
     b.recipient_name?.trim() || null, b.recipient_email?.trim() || null,
     b.recipient_phone !== undefined, b.recipient_phone || null]);

  // The primary recipient IS signer #1 — keep them in step (unless already signed).
  if (b.recipient_name !== undefined || b.recipient_email !== undefined || b.recipient_phone !== undefined) {
    const { rows: [p] } = await pool.query(`SELECT * FROM signature_signers WHERE signing_id = $1 AND signing_order = 1 ORDER BY id LIMIT 1`, [s.id]);
    if (p && p.status !== 'signed') {
      const emailChanged = String(p.signer_email).toLowerCase() !== String(u.recipient_email).toLowerCase();
      await pool.query(
        `UPDATE signature_signers SET signer_name = $2, signer_email = $3, signer_phone = $4,
           sign_token = CASE WHEN $5 THEN $6 ELSE sign_token END,
           status = CASE WHEN $5 THEN 'pending' ELSE status END, otp_code = NULL, updated_at = NOW() WHERE id = $1`,
        [p.id, u.recipient_name, u.recipient_email, u.recipient_phone || null, emailChanged, newToken()]);
    }
  }
  await audit(s.id, 'edited', req, { fields: Object.keys(b) });
  res.json({ success: true, data: cleanSigning(u) });
}));

/* ── Source PDF ─────────────────────────────────────────────────────────── */
router.post('/:id/source', upload.single('file'), add, safe(async (req, res) => {
  if (!req.file) return bad(res, 'No file provided');
  if (req.file.mimetype !== 'application/pdf') return bad(res, 'Only PDF documents can be signed. Convert the file to PDF first.', 415);
  const s = await loadSigning(req, req.params.id, { manage: true });
  if (!s) return notFound(res);
  if (s.is_locked || !OPEN_STATUSES.includes(s.status) || await anySigned(s.id)) return bad(res, 'Someone has already signed — the document can no longer be replaced.', 409);
  const pages = await esign.pdfPageCount(req.file.buffer);
  if (!pages) return bad(res, 'Unable to read the PDF. It may be corrupt or encrypted.');
  const { relPath } = esign.saveBuffer(req.file.buffer, 'pdf');
  const { rows: [u] } = await pool.query(
    `UPDATE document_signings SET source_file_path = $2, source_file_name = $3, source_mime = 'application/pdf', page_count = $4, updated_at = NOW()
      WHERE id = $1 RETURNING *`, [s.id, relPath, req.file.originalname, pages]);
  // Fields placed on pages that no longer exist would stamp nowhere.
  await pool.query(`DELETE FROM signature_fields WHERE signing_id = $1 AND page > $2`, [s.id, pages]);
  await audit(s.id, 'source_uploaded', req, { file: req.file.originalname, pages });
  res.json({ success: true, data: cleanSigning(u) });
}));

router.get('/:id/source', safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s?.source_file_path) return notFound(res);
  const buf = esign.readFile(s.source_file_path);
  if (!buf) return bad(res, 'Source file missing on disk', 404);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(s.source_file_name || 'document.pdf')}"`);
  res.send(buf);
}));

/* ── Fields (designer) ──────────────────────────────────────────────────── */
router.get('/:id/fields', view, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  const { rows } = await pool.query(
    `SELECT id, signer_id, field_type, page, x_ratio, y_ratio, w_ratio, h_ratio, required, label, font_size, filled
       FROM signature_fields WHERE signing_id = $1 ORDER BY page, id`, [s.id]);
  res.json({ success: true, data: rows });
}));

router.post('/:id/fields', add, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id, { manage: true });
  if (!s) return notFound(res);
  if (s.is_locked || !OPEN_STATUSES.includes(s.status) || await anySigned(s.id)) return bad(res, 'Someone has already signed — fields can no longer change.', 409);
  const { rows: signers } = await pool.query(`SELECT id, signing_order FROM signature_signers WHERE signing_id = $1`, [s.id]);
  const ids = new Set(signers.map(x => x.id));
  const byOrder = new Map(signers.map(x => [x.signing_order, x.id]));
  const fields = Array.isArray(req.body?.fields) ? req.body.fields : [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM signature_fields WHERE signing_id = $1`, [s.id]);
    for (const raw of fields) {
      const [f] = cleanFields([raw]);
      if (!f) continue;
      const signerId = ids.has(Number(raw.signer_id)) ? Number(raw.signer_id) : (byOrder.get(f.signer_order) ?? byOrder.get(1) ?? null);
      await client.query(
        `INSERT INTO signature_fields (signing_id, signer_id, field_type, page, x_ratio, y_ratio, w_ratio, h_ratio, required, label, font_size, company_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [s.id, signerId, f.field_type, Math.min(f.page, s.page_count || f.page), f.x_ratio, f.y_ratio, f.w_ratio, f.h_ratio,
         f.required, f.label, f.font_size, s.company_id]);
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
  const { rows } = await pool.query(`SELECT id, signer_id, field_type, page, x_ratio, y_ratio, w_ratio, h_ratio, required, label, font_size FROM signature_fields WHERE signing_id = $1 ORDER BY page, id`, [s.id]);
  await audit(s.id, 'fields_saved', req, { count: rows.length });
  res.json({ success: true, data: rows });
}));

/* ── Signers ────────────────────────────────────────────────────────────── */
router.get('/:id/signers', view, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  const { rows } = await pool.query(`SELECT * FROM signature_signers WHERE signing_id = $1 ORDER BY signing_order, id`, [s.id]);
  res.json({ success: true, data: rows.map(cleanSigner) });
}));

router.post('/:id/signers', add, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id, { manage: true });
  if (!s) return notFound(res);
  if (s.is_locked || !OPEN_STATUSES.includes(s.status)) return bad(res, 'Signers can only be added to an open request.', 409);
  const { signer_name, signer_email, signer_phone, signing_order, role = 'signer' } = req.body || {};
  if (!signer_name?.trim() || !EMAIL.test(String(signer_email || '').trim())) return bad(res, 'Signer name and a valid e-mail are required');
  if (!ROLES.includes(role)) return bad(res, 'Role must be signer, witness or CC');
  const { rows: [mx] } = await pool.query(`SELECT COALESCE(MAX(signing_order),1)::int AS m FROM signature_signers WHERE signing_id = $1`, [s.id]);
  const order = Math.max(2, parseInt(signing_order, 10) || mx.m + 1);
  const { rows: [row] } = await pool.query(
    `INSERT INTO signature_signers (signing_id, signer_name, signer_email, signer_phone, signing_order, role, sign_token, status, otp_channel, company_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9) RETURNING *`,
    [s.id, signer_name.trim(), signer_email.trim(), signer_phone || null, order, role, newToken(), signer_phone ? 'sms' : 'email', s.company_id]);
  await syncCounts(s.id);
  // Joining a request that is already out: send this person their invite now.
  if (s.status === 'sent' && role !== 'cc' && s.signing_mode !== 'sequential') await inviteSigners(s, [row]);
  await audit(s.id, 'signer_added', req, { signer_email: row.signer_email, role, signing_order: order });
  res.status(201).json({ success: true, data: cleanSigner(row) });
}));

async function loadSigner(s, sid) {
  if (!/^\d+$/.test(String(sid))) return null;
  const { rows: [x] } = await pool.query(`SELECT * FROM signature_signers WHERE id = $1 AND signing_id = $2`, [sid, s.id]);
  return x || null;
}

router.put('/:id/signers/:sid', add, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id, { manage: true });
  if (!s) return notFound(res);
  const x = await loadSigner(s, req.params.sid);
  if (!x) return notFound(res);
  if (s.is_locked || !OPEN_STATUSES.includes(s.status) || x.status === 'signed') return bad(res, 'A signer who has signed cannot be changed.', 409);
  const b = req.body || {};
  const name = b.signer_name !== undefined ? String(b.signer_name).trim() : x.signer_name;
  const email = b.signer_email !== undefined ? String(b.signer_email).trim() : x.signer_email;
  if (!name || !EMAIL.test(email)) return bad(res, 'Signer name and a valid e-mail are required');
  const role = x.signing_order === 1 ? 'signer' : (ROLES.includes(b.role) ? b.role : x.role);
  const order = x.signing_order === 1 ? 1 : Math.max(2, parseInt(b.signing_order, 10) || x.signing_order);
  const emailChanged = email.toLowerCase() !== String(x.signer_email).toLowerCase();
  const { rows: [u] } = await pool.query(
    `UPDATE signature_signers SET signer_name = $2, signer_email = $3, signer_phone = $4, role = $5, signing_order = $6,
       sign_token = CASE WHEN $7 THEN $8 ELSE sign_token END,
       status = CASE WHEN $7 THEN 'pending' ELSE status END, otp_code = NULL, updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [x.id, name, email, b.signer_phone !== undefined ? (b.signer_phone || null) : x.signer_phone, role, order, emailChanged, newToken()]);
  if (x.signing_order === 1) {
    await pool.query(`UPDATE document_signings SET recipient_name = $2, recipient_email = $3, recipient_phone = $4, updated_at = NOW() WHERE id = $1`,
      [s.id, u.signer_name, u.signer_email, u.signer_phone]);
  }
  await syncCounts(s.id);
  if (emailChanged && s.status === 'sent' && role !== 'cc') await inviteSigners(s, [u]);
  await audit(s.id, 'signer_edited', req, { signer_id: x.id, email_changed: emailChanged });
  res.json({ success: true, data: cleanSigner(u) });
}));

router.delete('/:id/signers/:sid', add, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id, { manage: true });
  if (!s) return notFound(res);
  const x = await loadSigner(s, req.params.sid);
  if (!x) return notFound(res);
  if (x.signing_order === 1) return bad(res, 'The primary recipient cannot be removed — change their details instead.', 409);
  if (x.status === 'signed' || s.is_locked) return bad(res, 'A signer who has signed cannot be removed.', 409);
  await pool.query(`DELETE FROM signature_signers WHERE id = $1`, [x.id]); // fields cascade
  const c = await syncCounts(s.id);
  await audit(s.id, 'signer_removed', req, { signer_email: x.signer_email });
  if (s.status === 'sent' && c.allSigned) await completeNow(s.id);
  res.json({ success: true });
}));

/* The sender copies a signer's link (to share by WhatsApp etc. when mail is off). */
router.post('/:id/signers/:sid/link', add, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id, { manage: true });
  if (!s) return notFound(res);
  const x = await loadSigner(s, req.params.sid);
  if (!x) return notFound(res);
  if (s.status !== 'sent') return bad(res, 'Send the request first — links work only once it is sent.', 409);
  if (x.role === 'cc') return bad(res, 'CC recipients do not sign.', 409);
  await audit(s.id, 'link_copied', req, { signer_email: x.signer_email });
  res.json({ success: true, link: `/sign/${x.sign_token}` });
}));

/* A signer opening their OWN link from "Waiting for me" (matched on their e-mail). */
router.get('/:id/my-link', safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  if (s.status !== 'sent') return bad(res, `This request is ${s.status}.`, 409);
  const emails = await myEmails(req);
  const { rows: [x] } = await pool.query(
    `SELECT * FROM signature_signers WHERE signing_id = $1 AND role <> 'cc' AND status IN ('pending','otp_sent')
        AND LOWER(signer_email) = ANY($2::text[]) ORDER BY signing_order LIMIT 1`, [s.id, emails]);
  if (!x) return bad(res, 'Nothing here is waiting for your signature.', 404);
  await audit(s.id, 'opened_from_pulse', req, { signer_email: x.signer_email });
  res.json({ success: true, link: `/sign/${x.sign_token}` });
}));

/* ══════════════════════════════════════════════════════════════════════════
   SEND / REMIND / REVOKE
   ══════════════════════════════════════════════════════════════════════════ */
async function inviteSigners(s, targets) {
  const results = [];
  for (const t of targets) {
    let r = { sent: false };
    try {
      r = await sendSigningInvite(t.signer_email, {
        signerName: t.signer_name, documentTitle: s.title, token: t.sign_token,
        message: s.message, expiryDate: s.expiry_date, companyId: s.company_id,
      });
    } catch (e) { r = { sent: false, error: e.message }; }
    await pool.query(`UPDATE signature_signers SET status = 'otp_sent', updated_at = NOW() WHERE id = $1 AND status = 'pending'`, [t.id]).catch(() => {});
    await notifyInternalSigner(s, t);
    results.push({ signer_id: t.id, email: t.signer_email, sent: !!r.sent, error: r.error || null });
  }
  return results;
}

/** Marks the request sent and e-mails whoever should sign now. */
async function dispatch(req, s) {
  await ensureSignatureFields(pool, s);
  const { rows: signers } = await pool.query(`SELECT * FROM signature_signers WHERE signing_id = $1 ORDER BY signing_order, id`, [s.id]);
  const c = await syncCounts(s.id);
  await pool.query(`UPDATE document_signings SET status = 'sent', sent_date = CURRENT_DATE, updated_at = NOW() WHERE id = $1`, [s.id]);
  const open = signers.filter(x => x.role !== 'cc' && x.status === 'pending');
  const targets = s.signing_mode === 'sequential' ? open.slice(0, 1) : open;
  const results = await inviteSigners(s, targets);
  await audit(s.id, 'sent', req, { recipients: targets.map(t => t.signer_email), mode: s.signing_mode });
  emitEsignEvent(s.id, 'request.sent', { recipients: targets.map(t => t.signer_email) });
  return { results, signers: c.total };
}

async function completeNow(id) {
  await pool.query(`UPDATE document_signings SET status = 'signed', is_locked = TRUE, locked_at = NOW(), signed_date = CURRENT_DATE, updated_at = NOW() WHERE id = $1`, [id]);
  try { await esign.finalizeSigning(id); } catch (e) { console.error('[esign] finalize:', e.message); }
  await onSigningCompleted(id);
  emitEsignEvent(id, 'request.completed', {});
}

router.post('/:id/send', add, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id, { manage: true });
  if (!s) return notFound(res);
  if (s.is_locked || !OPEN_STATUSES.includes(s.status)) return bad(res, `A ${s.status} request cannot be sent.`, 409);
  if (s.payment_required && !(Number(s.payment_amount) > 0)) return bad(res, 'Enter the payment amount, or turn off "Collect payment".');
  const out = await dispatch(req, s);
  res.json({ success: true, sent: out.results, signers: out.signers });
}));

router.post('/:id/remind', add, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id, { manage: true });
  if (!s) return notFound(res);
  if (s.status !== 'sent') return bad(res, 'Only a sent request can be reminded.', 409);
  const { rows: open } = await pool.query(
    `SELECT * FROM signature_signers WHERE signing_id = $1 AND role <> 'cc' AND status NOT IN ('signed','declined') ORDER BY signing_order, id`, [s.id]);
  const targets = s.signing_mode === 'sequential' ? open.slice(0, 1) : open;
  const results = [];
  for (const t of targets) {
    try {
      const r = await sendSigningReminder(t.signer_email, { signerName: t.signer_name, documentTitle: s.title, token: t.sign_token, companyId: s.company_id });
      results.push({ email: t.signer_email, sent: !!r.sent });
    } catch (e) { results.push({ email: t.signer_email, sent: false, error: e.message }); }
  }
  await pool.query(`UPDATE document_signings SET reminder_count = COALESCE(reminder_count,0) + 1, last_reminder_at = NOW() WHERE id = $1`, [s.id]);
  await audit(s.id, 'reminded', req, { count: targets.length });
  res.json({ success: true, reminded: results });
}));

router.post('/:id/revoke', add, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id, { manage: true });
  if (!s) return notFound(res);
  if (s.is_locked || !OPEN_STATUSES.includes(s.status)) return bad(res, `A ${s.status} request cannot be revoked.`, 409);
  const reason = String(req.body?.reason || '').trim() || 'Revoked by sender';
  const { rows: [u] } = await pool.query(
    `UPDATE document_signings SET status = 'revoked', declined_reason = $2, revoked_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *`,
    [s.id, reason]);
  await audit(s.id, 'revoked', req, { reason });
  emitEsignEvent(s.id, 'request.revoked', { reason });
  res.json({ success: true, data: cleanSigning(u) });
}));

/* ══════════════════════════════════════════════════════════════════════════
   READ-ONLY: audit, downloads, verify, attachments
   ══════════════════════════════════════════════════════════════════════════ */
router.get('/:id/audit', view, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  const { rows } = await pool.query(`SELECT id, event, actor_name, actor_ip, occurred_at, event_data FROM signature_audit_log WHERE signing_id = $1 ORDER BY occurred_at`, [s.id]);
  res.json({ success: true, data: rows });
}));

router.get('/:id/signed-pdf', safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  if (s.status !== 'signed') return bad(res, 'The document is not fully signed yet.', 409);
  let rel = s.signed_pdf_path;
  if (!rel) rel = (await esign.finalizeSigning(s.id))?.signed_pdf_path;
  const buf = rel ? esign.readFile(rel) : null;
  if (!buf) return bad(res, 'This request had no PDF attached, so there is no signed copy. Download the certificate instead.', 404);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="signed-${s.id}.pdf"`);
  res.send(buf);
}));

router.get('/:id/certificate', view, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  if (s.status !== 'signed') return bad(res, 'The certificate is issued once everyone has signed.', 409);
  let rel = s.certificate_path;
  if (!rel) {
    const cert = await esign.generateCertificate(s.id, s.document_hash);
    if (cert) { rel = cert.relPath; await pool.query(`UPDATE document_signings SET certificate_path = $2 WHERE id = $1`, [s.id, rel]); }
  }
  const buf = rel ? esign.readFile(rel) : null;
  if (!buf) return bad(res, 'Certificate not available.', 404);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="certificate-${s.id}.pdf"`);
  res.send(buf);
}));

router.get('/:id/verify', view, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  if (!s.signed_pdf_path || !s.document_hash) return res.json({ success: true, verified: false, reason: 'Document not yet signed.' });
  const buf = esign.readFile(s.signed_pdf_path);
  const current = buf ? esign.sha256(buf) : null;
  res.json({ success: true, verified: current === s.document_hash, stored_hash: s.document_hash, current_hash: current });
}));

router.get('/:id/attachments/:attId/download', view, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  const { rows: [a] } = await pool.query(`SELECT * FROM signature_attachments WHERE id = $1 AND signing_id = $2`, [req.params.attId, s.id]);
  if (!a) return notFound(res);
  const buf = esign.readFile(a.file_path);
  if (!buf) return bad(res, 'File missing on disk', 404);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(a.file_name || 'attachment')}"`);
  res.send(buf);
}));

/* ══════════════════════════════════════════════════════════════════════════
   SIGN INSIDE PULSE WITH MY SAVED SIGNATURE
   The signer is matched on their e-mail; every rule of the link applies
   (signCore.gate), and the login password is asked again — so an unlocked
   desk is not enough to sign as someone else.
   ══════════════════════════════════════════════════════════════════════════ */
async function mySignerRow(req, s) {
  const emails = await myEmails(req);
  if (!emails.length) return null;
  const { rows: [x] } = await pool.query(
    `SELECT * FROM signature_signers WHERE signing_id = $1 AND role <> 'cc' AND LOWER(signer_email) = ANY($2::text[])
      ORDER BY (status IN ('signed','declined')), signing_order LIMIT 1`, [s.id, emails]);
  return x || null;
}

router.get('/:id/my-signing', safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  const me = await mySignerRow(req, s);
  if (!me) return bad(res, 'You are not a signer on this document.', 404);
  const g = await gate(s, me, { allowDone: true });
  const fields = await signerFields(s, me);
  res.json({
    success: true,
    data: {
      id: s.id, title: s.title, doc_type: s.doc_type, message: s.message, status: s.status, expiry_date: s.expiry_date,
      has_source: !!s.source_file_path, page_count: s.page_count,
      payment_required: !!s.payment_required, payment_status: s.payment_status,
      signer: { id: me.id, name: me.signer_name, email: me.signer_email, status: me.status, signing_order: me.signing_order },
      can_sign: !g && me.status !== 'signed', blocked_reason: g?.error || (me.status === 'signed' ? 'You have already signed.' : null),
      fields,
    },
  });
}));

const signAsMeLimit = dbRateLimit({ windowMs: 15 * 60 * 1000, max: 8, bucket: 'esign_pw', key: req => `u${userIdOf(req)}` });

router.post('/:id/sign-as-me', signAsMeLimit, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  const me = await mySignerRow(req, s);
  if (!me) return bad(res, 'You are not a signer on this document.', 404);
  const g = await gate(s, me);
  if (g) return bad(res, g.error, g.status);
  if (s.payment_required && s.payment_status !== 'paid') return bad(res, 'This document needs a payment first — open it with “Sign via link”.', 402);

  const { password, fields = [] } = req.body || {};
  const { rows: [u] } = await pool.query(`SELECT password_hash FROM users WHERE id = $1 AND is_active = TRUE`, [userIdOf(req)]);
  if (!u?.password_hash) return bad(res, 'Your login has no password set, so it cannot confirm a signature. Use “Sign via link”.', 409);
  if (!password || !(await bcrypt.compare(String(password), u.password_hash))) {
    await audit(s.id, 'saved_signature_password_failed', req, { signer_email: me.signer_email });
    return bad(res, 'That password is not right.', 401);
  }

  const saved = await loadMySignature(userIdOf(req));
  if (!saved) return bad(res, 'Create your signature first (My Signature).', 409);

  // Every required box must be filled; signature / initials boxes must be "inserted".
  const own = await signerFields(s, me);
  const sent = new Map((Array.isArray(fields) ? fields : []).map(f => [Number(f.id), f]));
  const missing = own.filter(f => f.required && f.field_type !== 'checkbox' && (
    ['signature', 'initials'].includes(f.field_type) ? !sent.get(f.id)?.inserted : !String(sent.get(f.id)?.value ?? '').trim()));
  if (missing.length) return bad(res, `Fill every required box first (${missing.length} left).`);

  const out = await applySignature({
    signing: s, signer: me, req, method: 'saved_signature',
    fields: own.map(f => ({ id: f.id, value: sent.get(f.id)?.value ?? (f.field_type === 'checkbox' ? 'false' : '') })),
    signature: { type: saved.signature_type, data: saved.signature_type === 'typed' ? null : saved.signature, name: saved.signature_type === 'typed' ? saved.signature : null },
    initials: saved.initials ? { type: saved.initials_type, data: saved.initials_type === 'typed' ? null : saved.initials, name: saved.initials_type === 'typed' ? saved.initials : null } : null,
  });
  res.json({ success: true, all_signed: out.all_signed });
}));

router.post('/:id/decline-as-me', safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id);
  if (!s) return notFound(res);
  const me = await mySignerRow(req, s);
  if (!me) return bad(res, 'You are not a signer on this document.', 404);
  const g = await gate(s, me);
  if (g) return bad(res, g.error, g.status);
  await declineSigning({ signing: s, signer: me, reason: req.body?.reason, req });
  res.json({ success: true });
}));

/* ══════════════════════════════════════════════════════════════════════════
   IN-PERSON — the sender hands their device to a signer who is with them.
   ══════════════════════════════════════════════════════════════════════════ */
router.post('/:id/in-person', add, safe(async (req, res) => {
  const s = await loadSigning(req, req.params.id, { manage: true });
  if (!s) return notFound(res);
  if (s.is_locked || !OPEN_STATUSES.includes(s.status)) return bad(res, `A ${s.status} request cannot be signed.`, 409);
  let { signer_id } = req.body || {};
  if (s.status === 'pending') { await ensureSignatureFields(pool, s); await syncCounts(s.id); }
  const { rows: open } = await pool.query(
    `SELECT * FROM signature_signers WHERE signing_id = $1 AND role <> 'cc' AND status NOT IN ('signed','declined') ORDER BY signing_order, id`, [s.id]);
  const x = signer_id ? open.find(o => Number(o.id) === Number(signer_id)) : open[0];
  if (!x) return bad(res, 'No signer is left to sign in person.');
  if (s.signing_mode === 'sequential' && open[0] && open[0].id !== x.id) return bad(res, `It is ${open[0].signer_name}'s turn to sign first.`, 409);
  await pool.query(`UPDATE signature_signers SET in_person = TRUE, status = CASE WHEN status = 'pending' THEN 'otp_sent' ELSE status END WHERE id = $1`, [x.id]);
  await pool.query(`UPDATE document_signings SET status = 'sent', sent_date = COALESCE(sent_date, CURRENT_DATE), updated_at = NOW() WHERE id = $1`, [s.id]);
  await audit(s.id, 'in_person_started', req, { signer_email: x.signer_email, host: userNameOf(req) });
  res.json({ success: true, token: x.sign_token, signer: { id: x.id, name: x.signer_name, email: x.signer_email } });
}));

export default router;
