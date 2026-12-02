/**
 * publicQr.routes.js — Public (no-login) QR resolution surface
 *
 * Mounted at /api/v1/q WITHOUT verifyToken (same pattern as /sign and
 * /customer-portal). The QR image encodes /api/v1/q/:token; a customer scans
 * it with a phone camera and lands here. Every hit is recorded, then:
 *   file  → opened in the browser when it is a safe type (PDF, image, text,
 *           audio/video), otherwise downloaded (?dl=1 always downloads)
 *   url   → 302 redirect
 *   text  → minimal branded HTML page
 *   vcard → .vcf download (phone offers "Add contact")
 *
 * Responses are HTML-friendly because the client is a phone browser, not the app.
 *
 * Audit 2026-11-26: files were served inline with whatever MIME the uploader
 * sent (an HTML/SVG file ran script on the API origin), the logged IP came
 * from a forgeable X-Forwarded-For, vCard fields were not escaped (a newline
 * injected extra vCard lines) and the route had only the global rate limit.
 */

import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import pool from '../shared/db.js';
import { QRSHARE_DIR } from './qrshare.routes.js';
import { memoryRateLimit } from '../../middlewares/rateLimit.js';

const router = Router();

// Per-IP budget for the public scan URL: generous for a room full of phones on
// one Wi-Fi, low enough that a script can't pump scan counts or hammer files.
router.use(memoryRateLimit({ windowMs: 60 * 1000, max: 60, bucket: 'public_qr' }));

// Only these open inside the phone's browser; anything else downloads. The
// upload side refuses HTML/SVG/scripts too — this is the second wall, for any
// row stored before that check existed.
const INLINE_MIME = /^(application\/pdf|image\/(png|jpe?g|gif|webp|bmp)|text\/plain|video\/(mp4|webm)|audio\/(mpeg|mp4|ogg|wav))$/i;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

// vCard 3.0 text escaping (RFC 2426 §5): a newline in a field must not start a new property.
const vEsc = v => String(v ?? '')
  .replace(/\\/g, '\\\\')
  .replace(/\r?\n/g, '\\n')
  .replace(/[;,]/g, m => `\\${m}`);

const page = (title, body) => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
  body{font-family:system-ui,Segoe UI,Roboto,sans-serif;background:#f8f9fc;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}
  .card{background:#fff;border:1px solid #e9e4ff;border-radius:16px;padding:32px;max-width:520px;width:100%;box-shadow:0 8px 24px rgba(107,63,219,.08)}
  h1{font-size:18px;color:#1f2937;margin:0 0 12px}
  p{color:#4b5563;font-size:15px;line-height:1.6;white-space:pre-wrap;word-break:break-word;margin:0}
  .brand{color:#6B3FDB;font-weight:800;font-size:13px;letter-spacing:.4px;margin-bottom:16px}
</style></head>
<body><div class="card"><div class="brand">PULSE</div><h1>${esc(title)}</h1>${body}</div></body></html>`;

const errPage = (res, status, msg) =>
  res.status(status).type('html').send(page('QR Code Unavailable', `<p>${esc(msg)}</p>`));

function buildVcf(v) {
  const lines = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${vEsc(v.name)}`];
  if (v.name) {
    const parts = String(v.name).trim().split(/\s+/);
    const family = parts.length > 1 ? parts[parts.length - 1] : '';
    const given  = parts.length > 1 ? parts.slice(0, -1).join(' ') : (parts[0] || '');
    lines.push(`N:${vEsc(family)};${vEsc(given)};;;`);
  }
  if (v.designation)  lines.push(`TITLE:${vEsc(v.designation)}`);
  if (v.organization) lines.push(`ORG:${vEsc(v.organization)}`);
  if (v.phone)        lines.push(`TEL;TYPE=CELL:${vEsc(v.phone)}`);
  if (v.email)        lines.push(`EMAIL:${vEsc(v.email)}`);
  if (v.website)      lines.push(`URL:${vEsc(v.website)}`);
  if (v.address)      lines.push(`ADR;TYPE=WORK:;;${vEsc(String(v.address).replace(/\r?\n/g, ' '))};;;;`);
  lines.push('END:VCARD');
  return lines.join('\r\n');
}

router.get('/:token', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Tokens are 40 hex chars; anything else can't exist — skip the DB.
  if (!/^[a-f0-9]{40}$/.test(String(req.params.token)))
    return errPage(res, 404, 'This QR code is invalid or has been deactivated.');
  try {
    const { rows } = await pool.query(
      `SELECT * FROM qr_share_codes WHERE share_token = $1 LIMIT 1`,
      [req.params.token]
    );
    const qr = rows[0];
    if (!qr || !qr.is_active) return errPage(res, 404, 'This QR code is invalid or has been deactivated.');
    if (qr.expires_at && new Date(qr.expires_at) < new Date())
      return errPage(res, 410, 'This QR code has expired. Please request a new one.');

    // Track the scan (best-effort — never block delivery on analytics).
    // req.ip honours the app's trust-proxy setting; a raw X-Forwarded-For can be forged.
    try {
      await pool.query(
        `INSERT INTO qr_share_scans (qr_id, ip, user_agent) VALUES ($1,$2,$3)`,
        [qr.id, String(req.ip || '').slice(0, 64), String(req.headers['user-agent'] || '').slice(0, 500)]
      );
      await pool.query(
        `UPDATE qr_share_codes SET scan_count = scan_count + 1, last_scanned_at = NOW() WHERE id = $1`,
        [qr.id]
      );
    } catch { /* analytics only */ }

    if (qr.qr_type === 'url') return res.redirect(302, qr.target_url);

    if (qr.qr_type === 'text')
      return res.type('html').send(page(qr.title, `<p>${esc(qr.content_text)}</p>`));

    if (qr.qr_type === 'vcard') {
      const v = typeof qr.vcard === 'string' ? JSON.parse(qr.vcard) : (qr.vcard || {});
      const vcf = buildVcf(v);
      res.setHeader('Content-Type', 'text/vcard; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${(v.name || 'contact').replace(/[^\w .-]/g, '_')}.vcf"`);
      return res.send(vcf);
    }

    // file
    const root = path.resolve(QRSHARE_DIR, '..');
    const abs = path.resolve(root, qr.file_path || '');
    if (!qr.file_path || !abs.startsWith(root + path.sep) || !fs.existsSync(abs))
      return errPage(res, 404, 'The shared file is no longer available.');

    const inlineOk = INLINE_MIME.test(qr.file_mime || '');
    const disposition = req.query.dl === '1' || !inlineOk ? 'attachment' : 'inline';
    res.setHeader('Content-Type', inlineOk ? qr.file_mime : 'application/octet-stream');
    // Even a "safe" type is sandboxed: no script, no same-origin access. PDFs
    // are exempt — Chrome refuses to open its PDF viewer in a sandboxed page,
    // and that viewer is already isolated from the origin.
    if (qr.file_mime !== 'application/pdf')
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
    res.setHeader('Content-Disposition',
      `${disposition}; filename="${(qr.file_name || 'document').replace(/[^\w .()-]/g, '_')}"`);
    fs.createReadStream(abs).pipe(res);
  } catch (e) {
    console.error('[publicQr]', e.message);
    errPage(res, 500, 'Something went wrong. Please try again.');
  }
});

export default router;
