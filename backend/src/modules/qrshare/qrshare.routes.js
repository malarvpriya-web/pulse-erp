/**
 * qrshare.routes.js — QR Share Studio (authenticated surface)
 *
 * Staff create QR codes that point at a public tokenized URL (/api/v1/q/:token)
 * so a file / link / text / visiting-card can be shared with customers and
 * consultants WITHOUT sending the file itself. Every scan is tracked.
 *
 * NOT related to qr_attendance_* (site clock-in QRs, removed §278).
 *
 * Mounted at /api/v1/qr-codes with verifyToken in server.js.
 *   GET    /access        what the caller may see { full, team }
 *   POST   /              create (multipart when qr_type=file)
 *   GET    /mine          caller's own QR codes
 *   GET    /all           company list — HR/admin: whole company; managers: their team
 *   GET    /stats         analytics, same scope as /all
 *   GET    /:id           one record
 *   PATCH  /:id           edit (owner or HR/admin) — the token, so the printed QR, never changes
 *   GET    /:id/scans     scan log (owner, HR/admin, or creator's manager)
 *   PATCH  /:id/toggle    activate / deactivate (owner, HR/admin, or creator's manager)
 *   DELETE /:id           delete record + stored file (owner or HR/admin)
 *
 * Audit 2026-11-26: roles were read from req.user.role (primary role only),
 * row actions had no company check (an admin could toggle/delete another
 * company's QR by id), /all + /stats included NULL-company rows, every manager
 * saw the whole company, nothing could be edited, any file type (HTML, SVG,
 * .exe) could be uploaded and was then served inline from the API origin, and
 * a past or malformed expiry was accepted (malformed → 500).
 */

import { Router } from 'express';
import multer from 'multer';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pool from '../shared/db.js';
import { hasRole } from '../../middlewares/auth.middleware.js';
import { companyOf, requireCompanyScope, employeeOf } from '../../shared/scope.js';
import { teamSql } from '../attendance/attendance.authz.js';

const router = Router();
router.use(requireCompanyScope);

const multerOne = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } }).single('file'); // 25 MB
// multer errors (too large, bad field) are answered here as 400s instead of
// falling through to the global error handler as a 500.
const uploadFile = (req, res, next) => multerOne(req, res, (err) => {
  if (!err) return next();
  const msg = err.code === 'LIMIT_FILE_SIZE' ? 'File is larger than 25 MB' : 'Could not read the uploaded file';
  return res.status(400).json({ success: false, error: msg });
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// backend/src/modules/qrshare → backend/uploads/qrshare
export const QRSHARE_DIR = path.resolve(__dirname, '../../../uploads/qrshare');

/** Company-wide QR admins. Managers see only their team (see scopeSql). */
const FULL_ROLES = ['super_admin', 'superadmin', 'admin', 'hr', 'hr_manager'];
const isFull = req => hasRole(req, FULL_ROLES);
const userId = req => req.user?.userId ?? req.user?.id ?? null;

const safe = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    console.error('[qrshare]', e.message);
    res.status(500).json({ success: false, error: 'Something went wrong — please try again' });
  }
};

const TYPES = new Set(['file', 'url', 'text', 'vcard']);
const RECIPIENT_TYPES = new Set(['customer', 'consultant', 'vendor', 'partner', 'internal', 'other']);
const HEX_COLOR = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

// Files a customer's phone would run or render as a web page are refused:
// served from the API origin they could run script there (stored XSS).
const BLOCKED_EXT = new Set([
  'html', 'htm', 'xhtml', 'shtml', 'svg', 'svgz', 'xml', 'js', 'mjs', 'cjs', 'php', 'asp', 'aspx', 'jsp',
  'exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'pif', 'dll', 'sh', 'ps1', 'vbs', 'vbe', 'wsf', 'jar', 'hta', 'lnk', 'reg',
]);
const BLOCKED_MIME = /(html|svg|javascript|ecmascript|x-msdownload|x-sh|x-php|xml)/i;

function checkUpload(file) {
  const ext = (path.extname(file.originalname || '').slice(1) || '').toLowerCase();
  if (BLOCKED_EXT.has(ext) || BLOCKED_MIME.test(file.mimetype || ''))
    return 'This file type cannot be shared by QR (web pages, scripts and programs are blocked). Use PDF, image, Office or ZIP.';
  if (!file.size) return 'The file is empty';
  return null;
}

function saveFile(buffer, originalName) {
  if (!fs.existsSync(QRSHARE_DIR)) fs.mkdirSync(QRSHARE_DIR, { recursive: true });
  const ext  = (path.extname(originalName || '') || '.bin').slice(1).toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  const name = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(QRSHARE_DIR, name), buffer);
  return path.posix.join('qrshare', name); // stored relative to backend/uploads
}

function removeFile(relPath) {
  if (!relPath) return;
  const root = path.resolve(QRSHARE_DIR, '..');
  const abs = path.resolve(root, relPath);
  // Only unlink inside the uploads dir — never follow a stored path elsewhere
  if (abs.startsWith(root + path.sep) && fs.existsSync(abs)) {
    try { fs.unlinkSync(abs); } catch { /* best-effort */ }
  }
}

/** '' / undefined → null; bad or past date → { error }. */
function parseExpiry(v) {
  if (v == null || v === '' || v === 'null') return { value: null };
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return { error: 'Expiry is not a valid date' };
  if (d.getTime() <= Date.now()) return { error: 'Expiry must be in the future' };
  return { value: d.toISOString() };
}

function parseVcard(v) {
  let j = v;
  if (typeof v === 'string') { try { j = JSON.parse(v); } catch { return null; } }
  if (!j || typeof j !== 'object') return null;
  const keep = ['name', 'designation', 'organization', 'phone', 'email', 'website', 'address'];
  const out = {};
  for (const k of keep) out[k] = String(j[k] ?? '').trim().slice(0, 300);
  return out;
}

/* ── Scope ───────────────────────────────────────────────────────────────── */
// The list/analytics base: qr_share_codes q JOIN users u JOIN employees e (creator).
const BASE_FROM = `
  FROM qr_share_codes q
  LEFT JOIN users u     ON u.id = q.created_by
  LEFT JOIN employees e ON e.id = u.employee_id`;

/**
 * WHERE text for what the caller may see in /all and /stats, or null when they
 * have no such view. Company is always pinned (global super admin: none).
 */
async function scopeSql(req, params) {
  const cid = companyOf(req);
  const parts = [];
  if (cid != null) { params.push(cid); parts.push(`q.company_id = $${params.length}`); }
  if (isFull(req)) return parts.length ? parts.join(' AND ') : 'TRUE';
  const me = await employeeOf(req, pool);
  if (me == null) return null;
  params.push(userId(req));
  parts.push(`(q.created_by = $${params.length} OR (e.id IS NOT NULL AND ${teamSql('e', me)}))`);
  return parts.join(' AND ');
}

async function hasTeam(req) {
  const me = await employeeOf(req, pool);
  if (me == null) return false;
  const { rows } = await pool.query(`SELECT 1 FROM employees e WHERE ${teamSql('e', me)} LIMIT 1`).catch(() => ({ rows: [] }));
  return rows.length > 0;
}

/** Load one row the caller may act on. level: 'view' (owner/admin/manager) | 'edit' (owner/admin). */
async function loadOwned(req, res, level = 'view') {
  const id = /^\d{1,9}$/.test(String(req.params.id)) ? Number(req.params.id) : NaN;
  if (!Number.isFinite(id)) { res.status(400).json({ success: false, error: 'Invalid id' }); return null; }
  const cid = companyOf(req);
  const { rows } = await pool.query(
    `SELECT q.*, COALESCE(u.name, u.email) AS creator_name, e.office_id AS creator_office_id, e.id AS creator_employee_id
       ${BASE_FROM}
      WHERE q.id = $1 AND ($2::int IS NULL OR q.company_id = $2)`, [id, cid]);
  const row = rows[0];
  if (!row) { res.status(404).json({ success: false, error: 'QR code not found' }); return null; }
  if (row.created_by === userId(req) || isFull(req)) return row;
  if (level === 'view' && row.creator_employee_id) {
    const me = await employeeOf(req, pool);
    if (me != null) {
      const { rows: t } = await pool.query(
        `SELECT 1 FROM employees e WHERE e.id = $1 AND ${teamSql('e', me)} LIMIT 1`, [row.creator_employee_id]);
      if (t.length) return row;
    }
  }
  res.status(403).json({ success: false, error: level === 'edit' ? 'Only the creator or HR/admin can change this QR code' : 'Not your QR code' });
  return null;
}

/* ── ACCESS (drives which tabs the page shows) ──────────────────────────── */
router.get('/access', safe(async (req, res) => {
  const full = isFull(req);
  res.json({ success: true, data: { full, team: full ? true : await hasTeam(req) } });
}));

/* ── RECIPIENT PICKER ────────────────────────────────────────────────────── */
// "Created For" picks a real customer (CRM account), vendor or employee instead
// of free text. Names only — anyone making a QR may pick, without needing CRM
// or Procurement access, so nothing else about the party is returned.
// Consultant / partner / other stay free text (they are rarely in the system).
const PICK_SQL = {
  customer: `SELECT a.id, COALESCE(NULLIF(a.account_name,''), a.name) AS name, a.industry AS sub
               FROM accounts a
              WHERE a.deleted_at IS NULL AND ($1::int IS NULL OR a.company_id = $1)
                AND COALESCE(NULLIF(a.account_name,''), a.name) IS NOT NULL
                AND ($2 = '' OR COALESCE(NULLIF(a.account_name,''), a.name) ILIKE '%' || $2 || '%')
              ORDER BY 2 LIMIT 50`,
  vendor:   `SELECT v.id, COALESCE(NULLIF(v.vendor_name,''), v.name) AS name,
                    CONCAT_WS(' · ', v.vendor_code, v.city) AS sub
               FROM vendors v
              WHERE v.deleted_at IS NULL AND ($1::int IS NULL OR v.company_id = $1)
                AND COALESCE(NULLIF(v.vendor_name,''), v.name) IS NOT NULL
                AND ($2 = '' OR COALESCE(NULLIF(v.vendor_name,''), v.name) ILIKE '%' || $2 || '%'
                     OR v.vendor_code ILIKE '%' || $2 || '%')
              ORDER BY 2 LIMIT 50`,
  internal: `SELECT e.id, TRIM(CONCAT_WS(' ', e.first_name, e.last_name)) AS name,
                    CONCAT_WS(' · ', e.office_id, e.department) AS sub
               FROM employees e
              WHERE ($1::int IS NULL OR e.company_id = $1) AND LOWER(COALESCE(e.status,'active')) = 'active'
                AND ($2 = '' OR CONCAT_WS(' ', e.first_name, e.last_name, e.office_id) ILIKE '%' || $2 || '%')
              ORDER BY 2 LIMIT 50`,
};

router.get('/recipients', safe(async (req, res) => {
  const sql = PICK_SQL[String(req.query.type || '')];
  if (!sql) return res.json({ success: true, data: [] });
  const q = String(req.query.q || '').trim().slice(0, 80).replace(/[%_\\]/g, m => `\\${m}`);
  const { rows } = await pool.query(sql, [companyOf(req), q]);
  res.json({ success: true, data: rows });
}));

/* ── CREATE ──────────────────────────────────────────────────────────────── */
router.post('/', uploadFile, safe(async (req, res) => {
  const {
    title, qr_type = 'file', target_url, content_text, vcard,
    recipient_name, recipient_type = 'customer',
    fg_color = '#000000', bg_color = '#FFFFFF', with_logo = 'false',
    expires_at,
  } = req.body;

  if (!title?.trim()) return res.status(400).json({ success: false, error: 'Title is required' });
  if (title.trim().length > 255) return res.status(400).json({ success: false, error: 'Title is too long (255 max)' });
  if (!TYPES.has(qr_type)) return res.status(400).json({ success: false, error: 'Invalid QR type' });
  if (!HEX_COLOR.test(fg_color) || !HEX_COLOR.test(bg_color))
    return res.status(400).json({ success: false, error: 'Colors must be hex like #6B3FDB' });
  const recType = RECIPIENT_TYPES.has(recipient_type) ? recipient_type : 'other';
  const exp = parseExpiry(expires_at);
  if (exp.error) return res.status(400).json({ success: false, error: exp.error });

  let filePath = null, fileName = null, fileMime = null, fileSize = null;
  let vcardJson = null;

  if (qr_type === 'file') {
    if (!req.file) return res.status(400).json({ success: false, error: 'No file uploaded' });
    const bad = checkUpload(req.file);
    if (bad) return res.status(400).json({ success: false, error: bad });
  } else if (qr_type === 'url') {
    if (!/^https?:\/\/[^\s]+$/i.test(String(target_url || '').trim())) return res.status(400).json({ success: false, error: 'A valid http(s) URL is required' });
  } else if (qr_type === 'text') {
    if (!content_text?.trim()) return res.status(400).json({ success: false, error: 'Text content is required' });
  } else if (qr_type === 'vcard') {
    vcardJson = parseVcard(vcard);
    if (!vcardJson?.name) return res.status(400).json({ success: false, error: 'Visiting card needs at least a name' });
  }

  if (qr_type === 'file') {
    filePath = saveFile(req.file.buffer, req.file.originalname);
    fileName = req.file.originalname;
    fileMime = req.file.mimetype || 'application/octet-stream';
    fileSize = req.file.size;
  }

  const token = crypto.randomBytes(20).toString('hex');
  const { rows } = await pool.query(
    `INSERT INTO qr_share_codes
       (company_id, created_by, title, qr_type, share_token,
        file_path, file_name, file_mime, file_size_bytes,
        target_url, content_text, vcard,
        recipient_name, recipient_type, fg_color, bg_color, with_logo, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     RETURNING *`,
    [companyOf(req), userId(req), title.trim(), qr_type, token,
     filePath, fileName, fileMime, fileSize,
     qr_type === 'url' ? target_url.trim() : null,
     qr_type === 'text' ? content_text.trim() : null,
     vcardJson ? JSON.stringify(vcardJson) : null,
     recipient_name?.trim() || null, recType, fg_color, bg_color,
     String(with_logo) === 'true', exp.value]
  );
  res.status(201).json({ success: true, data: rows[0] });
}));

/* ── MY QR CODES ─────────────────────────────────────────────────────────── */
router.get('/mine', safe(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM qr_share_codes
      WHERE created_by = $1 AND ($2::int IS NULL OR company_id = $2)
      ORDER BY created_at DESC LIMIT 500`,
    [userId(req), companyOf(req)]
  );
  res.json({ success: true, data: rows.map(r => ({ ...r, can_edit: true })) });
}));

/* ── ALL / TEAM ──────────────────────────────────────────────────────────── */
router.get('/all', safe(async (req, res) => {
  const params = [];
  const where = await scopeSql(req, params);
  if (where == null) return res.status(403).json({ success: false, error: 'Your login is not linked to an employee record' });
  const { rows } = await pool.query(
    `SELECT q.*, COALESCE(u.name, u.email) AS creator_name, e.office_id AS creator_office_id,
            e.department AS creator_department
       ${BASE_FROM}
      WHERE ${where}
      ORDER BY q.created_at DESC LIMIT 1000`, params);
  const full = isFull(req), me = userId(req);
  res.json({ success: true, data: rows.map(r => ({ ...r, can_edit: full || r.created_by === me })) });
}));

/* ── STATS ───────────────────────────────────────────────────────────────── */
router.get('/stats', safe(async (req, res) => {
  const params = [];
  const where = await scopeSql(req, params);
  if (where == null) return res.status(403).json({ success: false, error: 'Your login is not linked to an employee record' });
  const days = Math.min(365, Math.max(7, parseInt(req.query.days, 10) || 30));
  const dParams = [...params, days];
  const dIdx = dParams.length;

  const [totals, byCreator, byType, byRecipient, topScanned, daily] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS total_codes,
              COUNT(*) FILTER (WHERE q.is_active AND (q.expires_at IS NULL OR q.expires_at > NOW()))::int AS active_codes,
              COUNT(*) FILTER (WHERE q.expires_at IS NOT NULL AND q.expires_at <= NOW())::int AS expired_codes,
              COALESCE(SUM(q.scan_count),0)::int AS total_scans,
              COUNT(DISTINCT q.created_by)::int AS creators
         ${BASE_FROM} WHERE ${where}`, params),
    pool.query(
      `SELECT q.created_by, COALESCE(u.name, u.email) AS creator_name,
              e.office_id AS creator_office_id,
              COUNT(*)::int AS codes, COALESCE(SUM(q.scan_count),0)::int AS scans
         ${BASE_FROM} WHERE ${where}
        GROUP BY q.created_by, u.name, u.email, e.office_id
        ORDER BY codes DESC LIMIT 50`, params),
    pool.query(`SELECT q.qr_type, COUNT(*)::int AS codes ${BASE_FROM} WHERE ${where} GROUP BY q.qr_type`, params),
    pool.query(
      `SELECT COALESCE(q.recipient_type,'other') AS recipient_type, COUNT(*)::int AS codes,
              COALESCE(SUM(q.scan_count),0)::int AS scans
         ${BASE_FROM} WHERE ${where} GROUP BY 1 ORDER BY codes DESC`, params),
    pool.query(
      `SELECT q.id, q.title, q.qr_type, q.scan_count, q.last_scanned_at,
              COALESCE(u.name, u.email) AS creator_name
         ${BASE_FROM} WHERE ${where} AND q.scan_count > 0
        ORDER BY q.scan_count DESC LIMIT 10`, params),
    pool.query(
      `SELECT to_char(d::date, 'YYYY-MM-DD') AS day, COALESCE(s.scans,0)::int AS scans
         FROM generate_series(CURRENT_DATE - ($${dIdx}::int - 1), CURRENT_DATE, interval '1 day') d
         LEFT JOIN (
           SELECT s.scanned_at::date AS day, COUNT(*) AS scans
             FROM qr_share_scans s JOIN qr_share_codes q ON q.id = s.qr_id
             LEFT JOIN users u ON u.id = q.created_by
             LEFT JOIN employees e ON e.id = u.employee_id
            WHERE ${where} AND s.scanned_at >= CURRENT_DATE - ($${dIdx}::int - 1)
            GROUP BY 1) s ON s.day = d::date
        ORDER BY d`, dParams),
  ]);

  res.json({
    success: true,
    data: {
      days,
      totals: totals.rows[0],
      by_creator: byCreator.rows,
      by_type: byType.rows,
      by_recipient: byRecipient.rows,
      top_scanned: topScanned.rows,
      daily: daily.rows,
    },
  });
}));

/* ── ONE RECORD ──────────────────────────────────────────────────────────── */
router.get('/:id', safe(async (req, res) => {
  const row = await loadOwned(req, res, 'view');
  if (!row) return;
  res.json({ success: true, data: { ...row, can_edit: isFull(req) || row.created_by === userId(req) } });
}));

/* ── EDIT ────────────────────────────────────────────────────────────────── */
// The share token is never changed, so a QR already printed keeps working and
// now opens the new content. The type is fixed — make a new QR for another type.
router.patch('/:id', uploadFile, safe(async (req, res) => {
  const row = await loadOwned(req, res, 'edit');
  if (!row) return;
  const b = req.body || {};
  const sets = [];
  const vals = [];
  const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };

  if (b.title !== undefined) {
    if (!String(b.title).trim()) return res.status(400).json({ success: false, error: 'Title is required' });
    if (String(b.title).trim().length > 255) return res.status(400).json({ success: false, error: 'Title is too long (255 max)' });
    set('title', String(b.title).trim());
  }
  if (b.recipient_name !== undefined) set('recipient_name', String(b.recipient_name).trim() || null);
  if (b.recipient_type !== undefined) set('recipient_type', RECIPIENT_TYPES.has(b.recipient_type) ? b.recipient_type : 'other');
  for (const c of ['fg_color', 'bg_color']) {
    if (b[c] !== undefined) {
      if (!HEX_COLOR.test(b[c])) return res.status(400).json({ success: false, error: 'Colors must be hex like #6B3FDB' });
      set(c, b[c]);
    }
  }
  if (b.with_logo !== undefined) set('with_logo', String(b.with_logo) === 'true');
  if (b.expires_at !== undefined) {
    const exp = parseExpiry(b.expires_at);
    if (exp.error) return res.status(400).json({ success: false, error: exp.error });
    set('expires_at', exp.value);
  }

  if (row.qr_type === 'url' && b.target_url !== undefined) {
    if (!/^https?:\/\/[^\s]+$/i.test(String(b.target_url).trim())) return res.status(400).json({ success: false, error: 'A valid http(s) URL is required' });
    set('target_url', String(b.target_url).trim());
  }
  if (row.qr_type === 'text' && b.content_text !== undefined) {
    if (!String(b.content_text).trim()) return res.status(400).json({ success: false, error: 'Text content is required' });
    set('content_text', String(b.content_text).trim());
  }
  if (row.qr_type === 'vcard' && b.vcard !== undefined) {
    const v = parseVcard(b.vcard);
    if (!v?.name) return res.status(400).json({ success: false, error: 'Visiting card needs at least a name' });
    set('vcard', JSON.stringify(v));
  }
  let oldFile = null;
  if (row.qr_type === 'file' && req.file) {
    const bad = checkUpload(req.file);
    if (bad) return res.status(400).json({ success: false, error: bad });
    set('file_path', saveFile(req.file.buffer, req.file.originalname));
    set('file_name', req.file.originalname);
    set('file_mime', req.file.mimetype || 'application/octet-stream');
    set('file_size_bytes', req.file.size);
    oldFile = row.file_path;
  }

  if (!sets.length) return res.status(400).json({ success: false, error: 'Nothing to change' });
  vals.push(row.id);
  const { rows } = await pool.query(
    `UPDATE qr_share_codes SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  if (oldFile) removeFile(oldFile);
  res.json({ success: true, data: rows[0] });
}));

/* ── SCAN LOG ────────────────────────────────────────────────────────────── */
router.get('/:id/scans', safe(async (req, res) => {
  const row = await loadOwned(req, res, 'view');
  if (!row) return;
  const { rows } = await pool.query(
    `SELECT id, scanned_at, ip, user_agent FROM qr_share_scans
      WHERE qr_id = $1 ORDER BY scanned_at DESC LIMIT 500`, [row.id]
  );
  res.json({ success: true, data: rows });
}));

/* ── ACTIVATE / DEACTIVATE ───────────────────────────────────────────────── */
router.patch('/:id/toggle', safe(async (req, res) => {
  const row = await loadOwned(req, res, 'view');
  if (!row) return;
  const { rows } = await pool.query(
    `UPDATE qr_share_codes SET is_active = NOT is_active WHERE id = $1 RETURNING *`, [row.id]
  );
  res.json({ success: true, data: rows[0] });
}));

/* ── DELETE ──────────────────────────────────────────────────────────────── */
router.delete('/:id', safe(async (req, res) => {
  const row = await loadOwned(req, res, 'edit');
  if (!row) return;
  await pool.query(`DELETE FROM qr_share_codes WHERE id = $1`, [row.id]);
  removeFile(row.file_path);
  res.json({ success: true, message: 'QR code deleted' });
}));

export default router;
