/**
 * esignCore.js — the one place that decides who may see / manage a signing
 * request, how a request is created, which records it can be linked to, and
 * what happens when it completes (rebuild of 26–27 Nov 26).
 *
 * Access (owner audit 26 Nov 26 — anyone could read, sign, or edit any
 * request by id):
 *   · super_admin / admin ("sign admins") see and manage every request of
 *     their company;
 *   · everyone else sees the requests they RAISED and the ones ADDRESSED to
 *     them (recipient or one of the signers, matched on any of their e-mails),
 *     and manages only the ones they raised;
 *   · every query is limited to the caller's company (companyOf).
 * Link tokens, OTP codes and signature images never leave the server through
 * the authenticated API — a signer opens their own link via /signatures/:id/my-link.
 */
import crypto from 'crypto';
import dns from 'dns/promises';
import net from 'net';
import pool from '../shared/db.js';
import * as esign from '../../services/esign.service.js';
import { hasRole, can } from '../../middlewares/auth.middleware.js';
import { companyOf } from '../../shared/scope.js';
import { isHrRecordUser } from '../../shared/employeeAccess.js';

export const SIGN_ADMIN_ROLES = ['super_admin', 'admin'];
export const isSignAdmin = (req) => hasRole(req, ...SIGN_ADMIN_ROLES);
export const userIdOf = (req) => req.user?.userId ?? req.user?.id ?? null;
export const employeeIdOf = (req) => req.user?.employee_id ?? null;
export const userNameOf = (req) => req.user?.name ?? req.user?.email ?? 'Unknown';
export const STATUSES = ['pending', 'sent', 'signed', 'declined', 'revoked', 'expired'];
export const OPEN_STATUSES = ['pending', 'sent'];
export const newToken = () => crypto.randomBytes(32).toString('hex');

/** True when the caller has a company, or is a genuine global super admin. */
export const hasTenant = (req) => companyOf(req) != null || req.scope?.isGlobal === true;

/** Every e-mail the caller is known by (login + their employee record). */
export async function myEmails(req) {
  if (req._esignEmails) return req._esignEmails;
  const set = new Set();
  if (req.user?.email) set.add(String(req.user.email).toLowerCase());
  const uid = userIdOf(req);
  if (uid) {
    const { rows: [u] } = await pool.query(`SELECT email FROM users WHERE id = $1`, [uid]).catch(() => ({ rows: [] }));
    if (u?.email) set.add(String(u.email).toLowerCase());
  }
  const emp = employeeIdOf(req);
  if (emp) {
    const { rows: [e] } = await pool.query(
      `SELECT company_email, personal_email FROM employees WHERE id = $1`, [emp]).catch(() => ({ rows: [] }));
    for (const v of [e?.company_email, e?.personal_email]) if (v) set.add(String(v).toLowerCase());
  }
  req._esignEmails = [...set];
  return req._esignEmails;
}

export function raisedBy(req, s) {
  const u = userIdOf(req), e = employeeIdOf(req);
  return (s.created_by_user_id != null && u != null && Number(s.created_by_user_id) === Number(u))
      || (s.created_by != null && e != null && Number(s.created_by) === Number(e));
}
export const canManage = (req, s) => isSignAdmin(req) || raisedBy(req, s);

/**
 * The request if the caller may see it (manage=false) or manage it
 * (manage=true); null otherwise — the route answers 404 either way, so ids of
 * other people's requests leak nothing.
 */
export async function loadSigning(req, id, { manage = false, db = pool } = {}) {
  if (!/^\d+$/.test(String(id ?? '')) || !hasTenant(req)) return null;
  const cid = companyOf(req);
  const { rows: [s] } = await db.query(
    `SELECT * FROM document_signings WHERE id = $1 AND ($2::int IS NULL OR company_id = $2::int)`, [id, cid]);
  if (!s) return null;
  if (canManage(req, s)) return s;
  if (manage) return null;
  const emails = await myEmails(req);
  if (!emails.length) return null;
  if (emails.includes(String(s.recipient_email || '').toLowerCase())) return s;
  const { rows } = await db.query(
    `SELECT 1 FROM signature_signers WHERE signing_id = $1 AND LOWER(signer_email) = ANY($2::text[]) LIMIT 1`,
    [s.id, emails]);
  return rows.length ? s : null;
}

/** SQL fragment (+ params) limiting `s` rows to what the caller may see. */
export async function visibleSql(req, start) {
  const cid = companyOf(req);
  if (isSignAdmin(req)) return { sql: `($${start}::int IS NULL OR s.company_id = $${start}::int)`, params: [cid] };
  const emails = await myEmails(req);
  return {
    sql: `($${start}::int IS NULL OR s.company_id = $${start}::int)
      AND (s.created_by_user_id = $${start + 1}::int
           OR ($${start + 2}::int IS NOT NULL AND s.created_by = $${start + 2}::int)
           OR LOWER(s.recipient_email) = ANY($${start + 3}::text[])
           OR EXISTS (SELECT 1 FROM signature_signers ss
                       WHERE ss.signing_id = s.id AND LOWER(ss.signer_email) = ANY($${start + 3}::text[])))`,
    params: [cid, userIdOf(req), employeeIdOf(req), emails],
  };
}

/* ── What the authenticated API may return ─────────────────────────────── */
const SIGNING_HIDDEN = ['sign_token', 'signature_data', 'payment_order_id', 'signing_url'];
const SIGNER_HIDDEN  = ['sign_token', 'otp_code', 'otp_expires_at', 'otp_attempts', 'signature_data'];
export const cleanSigning = (s) => { if (!s) return s; const o = { ...s }; SIGNING_HIDDEN.forEach(k => delete o[k]); return o; };
export const cleanSigner  = (s) => { if (!s) return s; const o = { ...s }; SIGNER_HIDDEN.forEach(k => delete o[k]); return o; };

/* ── Audit — append-only, never breaks the main flow ───────────────────── */
export async function audit(signingId, event, req, extra = {}, actorName = null) {
  try {
    await pool.query(
      `INSERT INTO signature_audit_log (signing_id, event, actor_id, actor_name, actor_ip, actor_ua, event_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [signingId, event, req?.user ? userIdOf(req) : null, actorName || (req?.user ? userNameOf(req) : 'system'),
       req?.ip || req?.headers?.['x-forwarded-for'] || null, req?.headers?.['user-agent'] || null, JSON.stringify(extra)]);
  } catch { /* audit must never crash the main flow */ }
}

/* ── Counting: CC rows receive a copy, they never sign ─────────────────── */
export async function recount(db, signingId) {
  const { rows: [c] } = await db.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'signed' AND role <> 'cc')::int AS signed,
            COUNT(*) FILTER (WHERE role <> 'cc')::int AS total
       FROM signature_signers WHERE signing_id = $1`, [signingId]);
  return { signed: c.signed, total: c.total, allSigned: c.total > 0 && c.signed >= c.total };
}

/* ══════════════════════════════════════════════════════════════════════════
   LINKED RECORDS — what a request can be attached to
   ══════════════════════════════════════════════════════════════════════════ */
/**
 * label/ref: SQL for the picker; recip: [name, email] the request is usually
 * sent to; generated: Pulse can build the PDF itself (POST /signatures/from-record).
 * All tables carry company_id. Ids are compared as text so UUIDs (offers) fit.
 */
export const LINK_TYPES = {
  offer: {
    label: 'Offer letter', module: 'recruitment', generated: true, docType: 'Offer Letter',
    from: `offer_letters t JOIN candidates c ON c.id = t.candidate_id`,
    where: `t.deleted_at IS NULL AND t.offer_status IN ('sent','accepted')`,
    text: `COALESCE(t.offer_no, 'Offer') || ' — ' || COALESCE(c.full_name, '')`,
    recip: [`c.full_name`, `c.email`],
  },
  joining_letter: {
    label: 'Joining letter (employee)', module: 'hr', generated: true, docType: 'Employment Contract',
    from: `employees t`, where: `t.deleted_at IS NULL`,
    text: `t.name || COALESCE(' (' || t.office_id || ')', '')`,
    recip: [`t.name`, `COALESCE(t.company_email, t.personal_email)`],
  },
  employee: {
    label: 'Employee', module: 'hr', docType: 'Policy Acknowledgement',
    from: `employees t`, where: `t.deleted_at IS NULL`,
    text: `t.name || COALESCE(' (' || t.office_id || ')', '')`,
    recip: [`t.name`, `COALESCE(t.company_email, t.personal_email)`],
  },
  purchase_order: {
    label: 'Purchase order', module: 'procurement', generated: true, docType: 'Purchase Order',
    from: `purchase_orders t LEFT JOIN vendors v ON v.id = t.supplier_id`,
    where: `t.deleted_at IS NULL AND COALESCE(t.status,'') NOT IN ('draft','cancelled','rejected')`,
    text: `COALESCE(t.po_number, 'PO ' || t.id) || COALESCE(' — ' || v.vendor_name, '')`,
    recip: [`COALESCE(v.contact_person, v.vendor_name)`, `v.email`],
  },
  vendor: {
    label: 'Vendor', module: 'procurement', docType: 'Service Contract',
    from: `vendors t`, where: `t.deleted_at IS NULL`,
    text: `COALESCE(t.vendor_name, t.name) || COALESCE(' (' || t.vendor_code || ')', '')`,
    recip: [`COALESCE(t.contact_person, t.vendor_name)`, `t.email`],
  },
  amc_contract: {
    label: 'AMC contract', module: 'servicedesk', docType: 'AMC Contract',
    from: `amc_contracts t`, where: `t.deleted_at IS NULL`,
    text: `COALESCE(t.contract_number, 'AMC ' || t.id) || COALESCE(' — ' || t.product_name, '')`,
    recip: [`NULL`, `NULL`],
  },
  fat: {
    label: 'FAT sign-off', module: 'quality', docType: 'FAT Certificate',
    from: `fat_trackers t`, where: `TRUE`,
    text: `COALESCE(t.fat_number, 'FAT ' || t.id) || COALESCE(' — ' || t.product_name, '')`,
    recip: [`t.client_witness`, `NULL`],
  },
  sat: {
    label: 'SAT sign-off', module: 'quality', docType: 'SAT Certificate',
    from: `sat_trackers t`, where: `TRUE`,
    text: `COALESCE(t.sat_number, 'SAT ' || t.id) || COALESCE(' — ' || t.site_name, '')`,
    recip: [`t.client_representative`, `NULL`],
  },
  commissioning: {
    label: 'Commissioning report', module: 'projects', docType: 'Commissioning Report',
    // The one commissioning record since 15 Dec 26 (commissioning_workflows).
    from: `commissioning_workflows t`, where: `t.status <> 'cancelled'`,
    text: `COALESCE(t.workflow_number, 'Commissioning ' || t.id) || COALESCE(' — ' || t.customer_name, '') || COALESCE(' · ' || t.site_name, '')`,
    recip: [`t.customer_sign_name`, `NULL`],
  },
  ecn: {
    label: 'Engineering change (ECN)', module: 'engineering', docType: 'ECN Approval',
    from: `engineering_changes t`, where: `TRUE`,
    text: `COALESCE(t.ecn_number, 'ECN ' || t.id) || COALESCE(' — ' || t.title, '')`,
    recip: [`NULL`, `NULL`],
  },
  bom: {
    label: 'BOM', module: 'production', docType: 'BOM Approval',
    from: `bom_headers t`, where: `TRUE`,
    text: `COALESCE(t.bom_number, t.product_code, 'BOM ' || t.id) || COALESCE(' — ' || t.product_name, '') || COALESCE(' v' || t.version, '')`,
    recip: [`NULL`, `NULL`],
  },
  project: {
    label: 'Project', module: 'projects', docType: 'Customer Acceptance',
    from: `projects t`, where: `t.deleted_at IS NULL`,
    text: `COALESCE(t.project_code, t.project_number, 'Project ' || t.id) || COALESCE(' — ' || t.project_name, '')`,
    recip: [`COALESCE(t.client_name, t.customer_name)`, `NULL`],
  },
};

export const linkTypeList = () => Object.entries(LINK_TYPES).map(([value, t]) => ({
  value, label: t.label, generated: !!t.generated, doc_type: t.docType,
}));

/** Picker rows for one link type: [{ id, label, recipient_name, recipient_email }]. */
export async function searchLinkTargets(req, type, q = '', id = null) {
  const t = LINK_TYPES[type];
  if (!t) return [];
  const cid = companyOf(req);
  const params = [cid];
  let sql = `SELECT t.id::text AS id, ${t.text} AS label, ${t.recip[0]} AS recipient_name, ${t.recip[1]} AS recipient_email
               FROM ${t.from}
              WHERE ${t.where} AND ($1::int IS NULL OR t.company_id = $1::int)`;
  if (id != null && id !== '') { params.push(String(id)); sql += ` AND t.id::text = $${params.length}`; }
  else if (q) { params.push(`%${q}%`); sql += ` AND (${t.text}) ILIKE $${params.length}`; }
  sql += ` ORDER BY t.id DESC LIMIT 50`;
  const { rows } = await pool.query(sql, params);
  return rows;
}

/** The record's label, or null when it does not exist in the caller's company. */
export async function describeLink(req, type, id) {
  if (!type || id == null || id === '') return null;
  const rows = await searchLinkTargets(req, type, '', id);
  return rows[0] || null;
}

/* ══════════════════════════════════════════════════════════════════════════
   CREATE
   ══════════════════════════════════════════════════════════════════════════ */
const bool = (v) => v === true || v === 'true';
const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };

/**
 * Creates a request (status pending = draft) with its primary signer (#1).
 * `pdf` (Buffer) is stored as the document to sign when given.
 */
export async function createSigning(db, req, input) {
  const {
    title, doc_type = 'Other', recipient_name, recipient_email, recipient_phone,
    message, expiry_date, linked_entity_type, linked_entity_id, letter_type,
    require_otp, auto_reminder, reminder_interval_days, max_reminders,
    payment_required, payment_amount, payment_currency, payment_note,
    signing_mode, template_id, bulk_batch_id, pdf, pdf_name,
  } = input;
  const cid = companyOf(req);
  const payReq = bool(payment_required);
  let src = null, pages = null;
  if (pdf) {
    pages = await esign.pdfPageCount(pdf);
    if (!pages) throw Object.assign(new Error('Unable to read the PDF. It may be corrupt or encrypted.'), { status: 400 });
    src = esign.saveBuffer(pdf, 'pdf').relPath;
  }
  const { rows: [s] } = await db.query(
    `INSERT INTO document_signings
       (title, doc_type, recipient_name, recipient_email, recipient_phone, message, expiry_date,
        sign_token, status, workflow_type, linked_entity_type, linked_entity_id, letter_type,
        require_otp, auto_reminder, reminder_interval_days, max_reminders,
        payment_required, payment_amount, payment_currency, payment_note, payment_status,
        signing_mode, template_id, bulk_batch_id,
        source_file_path, source_file_name, source_mime, page_count,
        created_by, created_by_user_id, company_id, total_signers, signed_count)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,
             $24,$25,$26,$27,$28,$29,$30,1,0)
     RETURNING *`,
    [
      String(title).trim(), doc_type || 'Other', String(recipient_name).trim(), String(recipient_email).trim(),
      recipient_phone || null, message || null, expiry_date || null, newToken(),
      linked_entity_type || null, linked_entity_id != null && linked_entity_id !== '' ? String(linked_entity_id) : null,
      letter_type || null,
      bool(require_otp), bool(auto_reminder), int(reminder_interval_days, 3), int(max_reminders, 3),
      payReq, payReq && payment_amount ? Number(payment_amount) : null, payment_currency || 'INR',
      payment_note || null, payReq ? 'pending' : 'none',
      signing_mode === 'sequential' ? 'sequential' : 'parallel', template_id || null, bulk_batch_id || null,
      src, src ? (pdf_name || 'document.pdf') : null, src ? 'application/pdf' : null, pages,
      employeeIdOf(req), userIdOf(req), cid,
    ]);
  await db.query(
    `INSERT INTO signature_signers (signing_id, signer_name, signer_email, signer_phone, signing_order, role, sign_token, status, otp_channel, company_id)
     VALUES ($1,$2,$3,$4,1,'signer',$5,'pending',$6,$7)`,
    [s.id, s.recipient_name, s.recipient_email, s.recipient_phone || null, newToken(), s.recipient_phone ? 'sms' : 'email', cid]);
  return s;
}

/**
 * Every signer (not CC) who has no signature box gets one on the last page,
 * so a PDF sent without designing fields still carries the signatures.
 */
export async function ensureSignatureFields(db, signing) {
  if (!signing.source_file_path) return 0;
  const { rows: missing } = await db.query(
    `SELECT ss.id FROM signature_signers ss
      WHERE ss.signing_id = $1 AND ss.role <> 'cc'
        AND NOT EXISTS (SELECT 1 FROM signature_fields f WHERE f.signer_id = ss.id AND f.field_type = 'signature')
      ORDER BY ss.signing_order, ss.id`, [signing.id]);
  const page = signing.page_count || 1;
  let i = 0;
  for (const m of missing) {
    const col = i % 2, row = Math.floor(i / 2);
    const x = 0.08 + col * 0.46, y = Math.max(0.05, 0.86 - row * 0.09);
    await db.query(
      `INSERT INTO signature_fields (signing_id, signer_id, field_type, page, x_ratio, y_ratio, w_ratio, h_ratio, required, label, font_size, company_id)
       VALUES ($1,$2,'signature',$3,$4,$5,0.3,0.05,TRUE,'Signature',12,$6),
              ($1,$2,'date',$3,$4,$7,0.16,0.025,FALSE,'Date',10,$6)`,
      [signing.id, m.id, page, x, y, signing.company_id, y + 0.055]);
    i++;
  }
  return missing.length;
}

/* ══════════════════════════════════════════════════════════════════════════
   BUILD A REQUEST FROM A RECORD (Pulse makes the PDF)
   ══════════════════════════════════════════════════════════════════════════ */
const httpErr = (status, message) => Object.assign(new Error(message), { status });

export async function buildFromRecord(req, { entity_type, entity_id, letter_type }) {
  const cid = companyOf(req);
  if (entity_type === 'offer') {
    if (!(await can(req, 'recruitment', 'edit'))) throw httpErr(403, 'You need Recruitment edit access to send an offer letter.');
    const { offerLetterData, buildOfferLetterPdf } = await import('../recruitment/offerLetter.js');
    const d = await offerLetterData(pool, { companyId: cid, offerId: entity_id });
    if (!d) throw httpErr(404, 'Offer not found');
    if (!['sent', 'accepted'].includes(d.offer_status)) throw httpErr(409, 'Only an approved (sent) offer can go for e-signature. Approve it first.');
    if (!d.email) throw httpErr(400, 'The candidate has no e-mail address.');
    const out = await buildOfferLetterPdf(pool, { companyId: cid, offerId: entity_id, signatoryUserId: userIdOf(req) });
    return {
      pdf: out.pdf, pdf_name: `Offer_${d.offer_no || 'letter'}.pdf`,
      title: `Offer Letter — ${d.full_name}${d.offer_no ? ` (${d.offer_no})` : ''}`, doc_type: 'Offer Letter',
      recipient_name: d.full_name, recipient_email: d.email, recipient_phone: d.phone || null,
      expiry_date: d.offer_expiry_date || null,
      message: 'Please review your offer letter and sign it to accept the offer.',
    };
  }
  if (entity_type === 'joining_letter') {
    if (!isHrRecordUser(req)) throw httpErr(403, 'Only HR can send joining letters.');
    const { buildJoiningLetter, LETTER_TYPES: LT } = await import('../recruitment/joiningLetters.js');
    if (!LT[letter_type]) throw httpErr(400, 'Choose which letter to send (offer, appointment or confidentiality).');
    const { pdf, filename, employee } = await buildJoiningLetter(pool, { companyId: cid, employeeId: entity_id, type: letter_type, signatoryUserId: userIdOf(req) });
    const email = employee.company_email || employee.personal_email;
    if (!email) throw httpErr(400, 'The employee has no e-mail address on their record.');
    return {
      pdf, pdf_name: filename, title: `${LT[letter_type].label} — ${employee.name}`, doc_type: 'Employment Contract',
      recipient_name: employee.name, recipient_email: email, letter_type,
      message: `Please review and sign your ${LT[letter_type].label.toLowerCase()}.`,
    };
  }
  if (entity_type === 'purchase_order') {
    if (!(await can(req, 'procurement', 'edit'))) throw httpErr(403, 'You need Procurement edit access to send a PO for signature.');
    const { default: poRepo } = await import('../procurement/repositories/purchaseOrder.repository.js');
    const { buildPurchaseOrderPdf } = await import('../../utils/purchaseOrderPdf.js');
    const po = await poRepo.findById(entity_id, cid);
    if (!po) throw httpErr(404, 'Purchase order not found');
    if (['draft', 'cancelled', 'rejected'].includes(po.status)) throw httpErr(409, 'Only an approved purchase order can go for the vendor’s signature.');
    if (!po.supplier_email) throw httpErr(400, 'The vendor has no e-mail address.');
    const items = await poRepo.getItems(po.id, cid);
    const pdf = await buildPurchaseOrderPdf({
      poNumber: po.po_number, vendorName: po.supplier_name, items, totalAmount: po.total_amount,
      expectedDeliveryDate: po.expected_delivery_date, termsConditions: po.terms_conditions, poDate: po.order_date,
    });
    return {
      pdf, pdf_name: `PO_${String(po.po_number || po.id).replace(/[^\w.-]+/g, '_')}.pdf`,
      title: `Purchase Order ${po.po_number || po.id} — ${po.supplier_name}`, doc_type: 'Purchase Order',
      recipient_name: po.supplier_name || 'Vendor', recipient_email: po.supplier_email,
      message: 'Please sign to acknowledge and accept this purchase order.',
    };
  }
  throw httpErr(400, 'Pulse cannot build this document. Upload the PDF on Sign & Send instead.');
}

/* ══════════════════════════════════════════════════════════════════════════
   NOTIFY + COMPLETION HOOKS
   ══════════════════════════════════════════════════════════════════════════ */
export async function notifyUser(userId, title, message, refId, { type = 'esign', link = 'DocumentSigning' } = {}) {
  if (!userId) return;
  try {
    await pool.query(
      `INSERT INTO notifications (user_id, title, message, module_name, reference_id, notification_type, link)
       VALUES ($1,$2,$3,'documents',$4::int,$5,$6)`, [userId, title, message, Number(refId) || null, type, link]);
  } catch { /* non-blocking */ }
}

/**
 * A signer who has a Pulse login (matched on login or employee e-mail, same
 * company) gets an in-app "signature requested" note that opens My Signature,
 * where they sign with their saved signature. Matters while e-mail is not set up.
 */
export async function notifyInternalSigner(signing, signer) {
  if (!signer?.signer_email || signer.role === 'cc') return;
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT u.id FROM users u
         LEFT JOIN employees e ON e.id = u.employee_id
        WHERE u.is_active = TRUE
          AND (LOWER(u.email) = LOWER($1) OR LOWER(e.company_email) = LOWER($1) OR LOWER(e.personal_email) = LOWER($1))
          AND ($2::int IS NULL OR u.company_id = $2::int OR e.company_id = $2::int
               OR EXISTS (SELECT 1 FROM user_scope us WHERE us.user_id = u.id AND us.company_id = $2::int))`,
      [signer.signer_email, signing.company_id]);
    for (const r of rows) {
      await notifyUser(r.id, `Signature requested: ${signing.title}`,
        `Please review and sign "${signing.title}". Open My Signature to sign with your saved signature.`, signing.id,
        { type: 'esign_request', link: 'MySignature' });
    }
  } catch { /* non-blocking */ }
}

async function creatorUserId(s) {
  if (s.created_by_user_id) return s.created_by_user_id;
  if (!s.created_by) return null;
  const { rows: [u] } = await pool.query(`SELECT id FROM users WHERE employee_id = $1 LIMIT 1`, [s.created_by]);
  return u?.id ?? null;
}

/** Called once a request is fully signed (after the signed PDF is built). */
export async function onSigningCompleted(signingId) {
  const { rows: [s] } = await pool.query(`SELECT * FROM document_signings WHERE id = $1`, [signingId]);
  if (!s) return;
  const to = await creatorUserId(s);
  await notifyUser(to, `Signed: ${s.title}`, `All signers have signed "${s.title}". The signed PDF and certificate are ready.`, s.id);

  // CC: internal people get an in-app note that the signed copy is ready.
  const { rows: ccs } = await pool.query(
    `SELECT DISTINCT u.id FROM signature_signers ss JOIN users u ON LOWER(u.email) = LOWER(ss.signer_email)
      WHERE ss.signing_id = $1 AND ss.role = 'cc'`, [s.id]).catch(() => ({ rows: [] }));
  for (const c of ccs) await notifyUser(c.id, `Signed copy: ${s.title}`, `"${s.title}" has been signed by everyone.`, s.id);

  const buf = s.signed_pdf_path ? esign.readFile(s.signed_pdf_path) : null;

  // File the signed copy in the Document Vault, linked to the same record.
  try {
    const t = LINK_TYPES[s.linked_entity_type];
    const numericId = /^\d+$/.test(String(s.linked_entity_id || '')) ? Number(s.linked_entity_id) : null;
    const { rows: [prev] } = await pool.query(
      `SELECT id, revision FROM document_master WHERE signing_id = $1 AND deleted_at IS NULL ORDER BY revision DESC LIMIT 1`, [s.id]);
    if (buf) {
      await pool.query(
        `INSERT INTO document_master
           (file_name, original_file_name, title, mime_type, file_size_bytes, module_type, linked_entity_type, linked_entity_id,
            revision, revision_label, supersedes_id, checksum_sha256, approval_status, signed_status, signing_id,
            is_confidential, access_level, uploaded_by, uploaded_by_name, company_id, local_file_path)
         VALUES ($1,$1,$2,'application/pdf',$3,$4,$5,$6,$7,'Signed',$8,$9,'approved','signed',$10,$11,$12,$13,'e-Signatures',$14,$15)`,
        [`signed-${s.id}-${String(s.title).replace(/[^\w.-]+/g, '_').slice(0, 80)}.pdf`, s.title, buf.length,
         t?.module || 'default', s.linked_entity_type || null, numericId,
         (prev?.revision || 0) + 1, prev?.id || null, s.document_hash || esign.sha256(buf), s.id,
         ['offer', 'joining_letter', 'employee'].includes(s.linked_entity_type), // HR paperwork is confidential
         ['offer', 'joining_letter', 'employee'].includes(s.linked_entity_type) ? 'restricted' : 'internal',
         to, s.company_id, s.signed_pdf_path]);
    }
    if (prev) await pool.query(`UPDATE document_master SET signed_status = 'signed', updated_at = NOW() WHERE id = $1`, [prev.id]);
  } catch (e) { console.error('[esign] vault filing failed:', e.message); }

  // Record-specific follow-ups.
  try {
    if (s.linked_entity_type === 'offer' && s.linked_entity_id) {
      await pool.query(`UPDATE offer_letters SET esign_signed_at = NOW(), updated_at = NOW() WHERE id::text = $1 AND company_id = $2`,
        [s.linked_entity_id, s.company_id]);
      await notifyUser(to, 'Offer letter signed', `${s.recipient_name} signed the offer letter. Open Offer & Onboarding and mark the offer Accepted to hire.`, s.id);
    }
    if (s.linked_entity_type === 'joining_letter' && s.linked_entity_id && s.letter_type && buf) {
      const { LETTER_TYPES: LT } = await import('../recruitment/joiningLetters.js');
      const { uploadFile } = await import('../../services/StorageService.js');
      const col = LT[s.letter_type]?.column; // fixed whitelist
      if (col) {
        const url = await uploadFile(buf, `signed_${s.letter_type}_letter_${s.linked_entity_id}.pdf`, 'application/pdf');
        await pool.query(`UPDATE employees SET ${col} = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3`,
          [url, Number(s.linked_entity_id), s.company_id]);
        await pool.query(
          `INSERT INTO employee_letter_issues (company_id, employee_id, letter_type, file_url, reference, issued_by)
           VALUES ($1,$2,$3,$4,$5,$6)`, [s.company_id, Number(s.linked_entity_id), s.letter_type, url, `e-sign #${s.id}`, to]);
      }
    }
  } catch (e) { console.error('[esign] completion follow-up failed:', e.message); }
}

export async function onSigningDeclined(signingId, by, reason) {
  const { rows: [s] } = await pool.query(`SELECT * FROM document_signings WHERE id = $1`, [signingId]);
  if (!s) return;
  await notifyUser(await creatorUserId(s), `Declined: ${s.title}`,
    `${by || 'A signer'} declined to sign "${s.title}"${reason ? `: ${reason}` : ''}.`, s.id);
}

/* ── Webhook URLs must be public (no SSRF into the server's network) ───── */
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:127.')
      || v.startsWith('::ffff:10.') || v.startsWith('::ffff:192.168.');
}
export async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw httpErr(400, 'Enter a valid http(s) URL.'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw httpErr(400, 'Enter a valid http(s) URL.');
  if (process.env.NODE_ENV === 'production' && u.protocol !== 'https:') throw httpErr(400, 'Webhook URLs must use https.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^localhost$/i.test(host) || host.endsWith('.local') || host.endsWith('.internal')) throw httpErr(400, 'Webhook URL must be a public address.');
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map(a => a.address);
  if (!addrs.length) throw httpErr(400, 'The webhook host could not be found.');
  if (addrs.some(privateIp)) throw httpErr(400, 'Webhook URL must be a public address.');
  return u.toString();
}
