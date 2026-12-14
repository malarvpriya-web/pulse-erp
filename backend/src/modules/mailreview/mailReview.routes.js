/**
 * /api/v1/mail-review — the owner's review of company e-mail IDs (8 Dec 26).
 * Mounted in server.js behind verifyToken + requireCompanyScope +
 * allowRoles('super_admin'): nobody else can reach any of it. Every open,
 * search, add, change and removal is written to mail_review_access_log.
 */
import express from 'express';
import pool from '../../config/db.js';
import { companyOf } from '../../shared/scope.js';
import { seal, open, testGoogle, testImap, syncAccount } from './mailReview.service.js';

const router = express.Router();
const bad = (msg, code = 400) => Object.assign(new Error(msg), { statusCode: code });
const fail = (res, e) => res.status(e.statusCode || 500).json({ error: e.message });
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

async function logAccess(req, action, { accountId = null, messageId = null, detail = null } = {}) {
  await pool.query(
    `INSERT INTO mail_review_access_log (company_id, user_id, user_name, account_id, message_id, action, detail, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [companyOf(req), req.user?.userId ?? req.user?.id ?? null, req.user?.name || req.user?.email || null,
     accountId, messageId, action, detail ? String(detail).slice(0, 500) : null, String(req.ip || '').slice(0, 64)]).catch(() => {});
}

const ACCOUNT_COLS = `a.id, a.address, a.person_name, a.employee_id, a.method, a.imap_host, a.imap_port, a.imap_secure, a.username,
  a.first_sync_days, a.is_active, a.last_synced_at, a.last_error, a.created_at, (a.password_enc IS NOT NULL) AS has_password`;

/* ── Settings: the Google Workspace connection ────────────────────────── */
router.get('/settings', async (req, res) => {
  try {
    const { rows: [s] } = await pool.query(`SELECT google_client_email, google_domain, updated_at, (google_key_enc IS NOT NULL) AS connected
                                              FROM mail_review_settings WHERE company_id = $1`, [companyOf(req)]);
    const key = s ? open((await pool.query(`SELECT google_key_enc FROM mail_review_settings WHERE company_id = $1`, [companyOf(req)])).rows[0]?.google_key_enc) : {};
    res.json({ google: { connected: !!s?.connected, client_email: s?.google_client_email || null, client_id: key.client_id || null, domain: s?.google_domain || null, updated_at: s?.updated_at || null },
               scope: 'https://www.googleapis.com/auth/gmail.readonly' });
  } catch (e) { fail(res, e); }
});

router.put('/settings', async (req, res) => {
  try {
    let key = req.body?.service_account_json;
    if (typeof key === 'string') { try { key = JSON.parse(key); } catch { throw bad('That is not a valid JSON key file'); } }
    if (!key?.client_email || !key?.private_key) throw bad('The key file must be a Google service-account key (it has client_email and private_key)');
    const domain = String(req.body?.domain || '').trim().toLowerCase() || null;
    await pool.query(
      `INSERT INTO mail_review_settings (company_id, google_key_enc, google_client_email, google_domain, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (company_id) DO UPDATE SET google_key_enc = EXCLUDED.google_key_enc, google_client_email = EXCLUDED.google_client_email,
         google_domain = EXCLUDED.google_domain, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [companyOf(req), seal({ client_email: key.client_email, private_key: key.private_key, client_id: key.client_id || null }),
       key.client_email, domain, req.user?.userId ?? req.user?.id ?? null]);
    await logAccess(req, 'settings', { detail: `Google key for ${key.client_email}` });
    res.json({ ok: true, client_email: key.client_email, client_id: key.client_id || null });
  } catch (e) { fail(res, e); }
});

/* ── Addresses ────────────────────────────────────────────────────────── */
router.get('/accounts', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${ACCOUNT_COLS}, e.name AS employee_name,
              (SELECT COUNT(*) FROM mail_review_messages m WHERE m.account_id = a.id AND m.direction = 'received')::int AS received,
              (SELECT COUNT(*) FROM mail_review_messages m WHERE m.account_id = a.id AND m.direction = 'sent')::int AS sent,
              (SELECT COUNT(*) FROM mail_review_messages m WHERE m.account_id = a.id AND m.deleted_in_mailbox)::int AS deleted,
              (SELECT MAX(mail_date) FROM mail_review_messages m WHERE m.account_id = a.id) AS latest
         FROM mail_review_accounts a LEFT JOIN employees e ON e.id = a.employee_id
        WHERE a.company_id = $1 AND a.deleted_at IS NULL ORDER BY a.address`, [companyOf(req)]);
    res.json({ data: rows });
  } catch (e) { fail(res, e); }
});

function accountFields(b, creating) {
  const f = {};
  for (const [k, max] of [['address', 254], ['person_name', 160], ['imap_host', 253], ['username', 254]]) {
    if (b[k] !== undefined) f[k] = String(b[k] ?? '').trim().slice(0, max) || null;
  }
  if (f.address !== undefined) {
    if (!f.address || !EMAIL_RE.test(f.address)) throw bad('Enter the full company e-mail ID, e.g. ravi@manifest.in');
    f.address = f.address.toLowerCase();
  }
  if (creating && !f.address) throw bad('E-mail ID is required');
  if (b.method !== undefined) { if (!['google', 'imap'].includes(b.method)) throw bad('Unknown method'); f.method = b.method; }
  if (b.employee_id !== undefined) f.employee_id = b.employee_id ? Number(b.employee_id) : null;
  if (b.imap_port !== undefined) f.imap_port = Number(b.imap_port) || 993;
  if (b.first_sync_days !== undefined) { const d = Number(b.first_sync_days); if (!(d >= 1 && d <= 3650)) throw bad('Copy history: 1–3650 days'); f.first_sync_days = d; }
  for (const k of ['imap_secure', 'is_active']) if (b[k] !== undefined) f[k] = !!b[k];
  if (b.password) f.password_enc = seal({ p: String(b.password) });
  return f;
}

router.post('/accounts', async (req, res) => {
  try {
    const f = accountFields(req.body || {}, true);
    f.method = f.method || 'google';
    if (f.method === 'imap' && (!f.imap_host || !f.password_enc)) throw bad('Mail server and password are needed for a non-Google address');
    const cols = Object.keys(f);
    const { rows: [a] } = await pool.query(
      `INSERT INTO mail_review_accounts (company_id, created_by, ${cols.join(', ')})
       VALUES ($1, $2, ${cols.map((_, i) => '$' + (i + 3)).join(', ')}) RETURNING id, address`,
      [companyOf(req), req.user?.userId ?? req.user?.id ?? null, ...cols.map(k => f[k])]);
    await logAccess(req, 'add_address', { accountId: a.id, detail: a.address });
    res.status(201).json({ data: a });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'That e-mail ID is already added' });
    fail(res, e);
  }
});

router.put('/accounts/:id', async (req, res) => {
  try {
    const f = accountFields(req.body || {}, false);
    const cols = Object.keys(f);
    if (!cols.length) throw bad('Nothing to change');
    const reset = ['address', 'method', 'imap_host', 'username'].some(k => f[k] !== undefined);
    const { rows: [a] } = await pool.query(
      `UPDATE mail_review_accounts SET ${cols.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = NOW()
              ${reset ? ", sync_cursor = '{}'::jsonb" : ''}
        WHERE id = $${cols.length + 1} AND company_id = $${cols.length + 2} AND deleted_at IS NULL RETURNING id, address`,
      [...cols.map(k => f[k]), req.params.id, companyOf(req)]);
    if (!a) throw bad('Address not found', 404);
    await logAccess(req, 'change_address', { accountId: a.id, detail: cols.filter(c => c !== 'password_enc').join(', ') });
    res.json({ data: a });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'That e-mail ID is already added' });
    fail(res, e);
  }
});

// Stop copying. keep_archive=false also deletes what was copied.
router.delete('/accounts/:id', async (req, res) => {
  try {
    const { rows: [a] } = await pool.query(
      `UPDATE mail_review_accounts SET deleted_at = NOW(), is_active = false, password_enc = NULL
        WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL RETURNING id, address`, [req.params.id, companyOf(req)]);
    if (!a) throw bad('Address not found', 404);
    let removed = 0;
    if (String(req.query.keep_archive) === 'false') {
      ({ rowCount: removed } = await pool.query(`DELETE FROM mail_review_messages WHERE account_id = $1`, [a.id]));
    }
    await logAccess(req, 'remove_address', { accountId: a.id, detail: `${a.address}${removed ? ` (deleted ${removed} copied e-mails)` : ' (copies kept)'}` });
    res.json({ ok: true, removed });
  } catch (e) { fail(res, e); }
});

async function accountOf(req) {
  const { rows: [a] } = await pool.query(
    `SELECT * FROM mail_review_accounts WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL`, [req.params.id, companyOf(req)]);
  if (!a) throw bad('Address not found', 404);
  return a;
}

router.post('/accounts/:id/test', async (req, res) => {
  try {
    const a = await accountOf(req);
    res.json({ data: a.method === 'imap' ? await testImap(a) : await testGoogle(a.company_id, a.address) });
  } catch (e) { fail(res, e); }
});

router.post('/accounts/:id/sync', async (req, res) => {
  try {
    const a = await accountOf(req);
    res.json({ data: await syncAccount(a.id) });
  } catch (e) { fail(res, e); }
});

/* ── Reading ──────────────────────────────────────────────────────────── */
// GET /accounts/:id/messages?direction=received|sent&search=&person=&from=&to=&deleted=1&attachments=1&page=
router.get('/accounts/:id/messages', async (req, res) => {
  try {
    const a = await accountOf(req);
    const q = req.query;
    const where = ['m.account_id = $1'];
    const params = [a.id];
    const add = (sql, v) => { params.push(v); where.push(sql.split('?').join('$' + params.length)); };
    if (q.direction) add('m.direction = ?', q.direction);
    if (q.from) add('m.mail_date >= ?::date', q.from);
    if (q.to) add(`m.mail_date < (?::date + INTERVAL '1 day')`, q.to);
    if (q.person) add('(m.from_email ILIKE ? OR m.to_emails::text ILIKE ? OR m.cc_emails::text ILIKE ?)', `%${q.person}%`);
    if (q.search) add(`to_tsvector('simple', COALESCE(m.subject,'') || ' ' || COALESCE(m.body_text,'') || ' ' || COALESCE(m.from_email,'')) @@ plainto_tsquery('simple', ?)`, q.search);
    if (q.deleted === '1') where.push('m.deleted_in_mailbox');
    if (q.attachments === '1') where.push(`jsonb_array_length(m.attachment_names) > 0`);
    const per = 50; const page = Math.max(parseInt(q.page, 10) || 1, 1);
    const { rows } = await pool.query(
      `SELECT m.id, m.direction, m.from_email, m.from_name, m.to_emails, m.cc_emails, m.subject, m.snippet, m.mail_date,
              m.attachment_names, m.deleted_in_mailbox, COUNT(*) OVER() AS total
         FROM mail_review_messages m WHERE ${where.join(' AND ')}
        ORDER BY m.mail_date DESC NULLS LAST, m.id DESC LIMIT ${per} OFFSET ${(page - 1) * per}`, params);
    const total = rows[0] ? Number(rows[0].total) : 0;
    rows.forEach(r => delete r.total);
    await logAccess(req, q.search || q.person ? 'search' : 'open_mailbox', {
      accountId: a.id, detail: [a.address, q.direction, q.search && `"${q.search}"`, q.person && `person ${q.person}`, q.from && `from ${q.from}`, q.to && `to ${q.to}`].filter(Boolean).join(' · '),
    });
    res.json({ data: rows, total, page, per_page: per, account: { id: a.id, address: a.address, person_name: a.person_name } });
  } catch (e) { fail(res, e); }
});

router.get('/messages/:id', async (req, res) => {
  try {
    const { rows: [m] } = await pool.query(
      `SELECT m.*, a.address AS account_address FROM mail_review_messages m JOIN mail_review_accounts a ON a.id = m.account_id
        WHERE m.id = $1 AND m.company_id = $2`, [req.params.id, companyOf(req)]);
    if (!m) throw bad('E-mail not found', 404);
    await logAccess(req, 'open_message', { accountId: m.account_id, messageId: m.id, detail: `${m.account_address}: ${m.subject || ''}` });
    res.json({ data: m });
  } catch (e) { fail(res, e); }
});

router.get('/access-log', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT l.*, a.address FROM mail_review_access_log l LEFT JOIN mail_review_accounts a ON a.id = l.account_id
        WHERE l.company_id = $1 ORDER BY l.created_at DESC LIMIT 300`, [companyOf(req)]);
    res.json({ data: rows });
  } catch (e) { fail(res, e); }
});

export default router;
