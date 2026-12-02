/**
 * QR Code Studio clean-up + samples (QR audit, 2026-11-26). One-off, idempotent.
 *
 * Writes a JSON backup (+ .sha256) to ../_backups/qr_codes_2026-11-26/ FIRST, then:
 *   1. Deletes the "SEED Qr Share Codes N" rows (generator junk: scan_count
 *      29/32/35 with one scan row each, files that were never on disk, a "url"
 *      row carrying a PDF, all already expired) and their scan rows.
 *   2. Re-derives scan_count / last_scanned_at from qr_share_scans for every
 *      row (the real "Manifest" card said 0 scans but had 2).
 *   3. Adds two "(Sample)" codes (a web link and a text note) with a few
 *      sample scans, so every tab shows something (owner rule: keep 1–2
 *      samples per page).
 * Each step is audit-logged (module 'documents', reference_type 'cleanup').
 *
 * Usage (from backend/): node scripts/samples/qr-codes-cleanup-and-samples-2026-11-26.mjs
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import pool from '../../src/config/db.js';

const CO = 1;
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../../../../_backups/qr_codes_2026-11-26');
fs.mkdirSync(dir, { recursive: true });

const client = await pool.connect();
try {
  const { rows: junk } = await client.query(
    `SELECT * FROM qr_share_codes WHERE title LIKE 'SEED Qr Share Codes%' AND (company_id = $1 OR company_id IS NULL)`, [CO]);
  const junkIds = junk.map(r => r.id);
  const { rows: junkScans } = junkIds.length
    ? await client.query('SELECT * FROM qr_share_scans WHERE qr_id = ANY($1::int[])', [junkIds])
    : { rows: [] };
  const { rows: drift } = await client.query(`
    SELECT q.id, q.scan_count AS old_count, q.last_scanned_at AS old_last,
           COALESCE(s.n, 0)::int AS new_count, s.last AS new_last
      FROM qr_share_codes q
      LEFT JOIN (SELECT qr_id, COUNT(*) AS n, MAX(scanned_at) AS last FROM qr_share_scans GROUP BY qr_id) s ON s.qr_id = q.id
     WHERE NOT (q.id = ANY($1::int[]))
       AND (q.scan_count IS DISTINCT FROM COALESCE(s.n, 0)::int OR q.last_scanned_at IS DISTINCT FROM s.last)`, [junkIds]);

  const backup = { taken_at: new Date().toISOString(), junk_codes: junk, junk_scans: junkScans, scan_count_before: drift };
  const file = path.join(dir, `qr_cleanup_${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const text = JSON.stringify(backup, null, 2);
  fs.writeFileSync(file, text);
  fs.writeFileSync(file + '.sha256', crypto.createHash('sha256').update(text).digest('hex') + '  ' + path.basename(file) + '\n');
  console.log('backup:', file);

  await client.query('BEGIN');
  const { rows: [admin] } = await client.query(`
    SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
     WHERE LOWER(r.code) = 'super_admin' AND u.is_active = TRUE
     ORDER BY (LOWER(u.email) = 'superadmin@manifest.in') DESC, u.id LIMIT 1`);
  const audit = (action, oldData, newData) => client.query(
    `INSERT INTO audit_logs (user_id, module_name, action_type, reference_id, reference_type, old_data_json, new_data_json, company_id)
     VALUES ($1, 'documents', $2, NULL, 'cleanup', $3, $4, $5) RETURNING id`,
    [admin?.id ?? null, action, JSON.stringify(oldData), JSON.stringify(newData), CO]);
  const ids = [];

  if (junkIds.length) {
    await client.query('DELETE FROM qr_share_codes WHERE id = ANY($1::int[])', [junkIds]); // scans cascade
    ids.push((await audit('delete', { qr_share_code_ids: junkIds, scan_rows: junkScans.length },
      { reason: 'SEED generator rows (QR audit 2026-11-26)', backup: path.basename(file) })).rows[0].id);
  }

  if (drift.length) {
    await client.query(`
      UPDATE qr_share_codes q SET scan_count = COALESCE(s.n, 0), last_scanned_at = s.last
        FROM qr_share_codes q2
        LEFT JOIN (SELECT qr_id, COUNT(*) AS n, MAX(scanned_at) AS last FROM qr_share_scans GROUP BY qr_id) s ON s.qr_id = q2.id
       WHERE q.id = q2.id AND q.id = ANY($1::int[])`, [drift.map(d => d.id)]);
    ids.push((await audit('update', { scan_count_before: drift.map(d => ({ id: d.id, scan_count: d.old_count })) },
      { reason: 'scan_count re-derived from qr_share_scans', after: drift.map(d => ({ id: d.id, scan_count: d.new_count })) })).rows[0].id);
  }

  const samples = [
    { title: 'Company Website (Sample)', qr_type: 'url', target_url: 'https://www.manifest-tech.in',
      recipient_name: 'Visitors at trade fair (Sample)', recipient_type: 'customer', fg: '#6B3FDB', logo: true, scans: 3 },
    { title: 'Site Visit Instructions (Sample)', qr_type: 'text',
      content_text: 'Report to the security gate with photo ID.\nSafety shoes and helmet are mandatory beyond the yellow line.\nContact the site engineer on arrival. (Sample)',
      recipient_name: 'Consultant site visit (Sample)', recipient_type: 'consultant', fg: '#000000', logo: false, scans: 1 },
  ];
  const added = [];
  for (const s of samples) {
    const { rows: ex } = await client.query('SELECT id FROM qr_share_codes WHERE title = $1 AND company_id = $2', [s.title, CO]);
    if (ex.length) continue;
    const { rows: [row] } = await client.query(
      `INSERT INTO qr_share_codes (company_id, created_by, title, qr_type, share_token, target_url, content_text,
                                   recipient_name, recipient_type, fg_color, bg_color, with_logo, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'#FFFFFF',$11, NOW() + interval '1 year') RETURNING id`,
      [CO, admin.id, s.title, s.qr_type, crypto.randomBytes(20).toString('hex'), s.target_url || null, s.content_text || null,
       s.recipient_name, s.recipient_type, s.fg, s.logo]);
    for (let i = 0; i < s.scans; i++) {
      await client.query(
        `INSERT INTO qr_share_scans (qr_id, scanned_at, ip, user_agent) VALUES ($1, NOW() - ($2 || ' days')::interval, 'sample', 'Sample scan (Sample)')`,
        [row.id, String(i * 2 + 1)]);
    }
    await client.query(
      `UPDATE qr_share_codes SET scan_count = (SELECT COUNT(*) FROM qr_share_scans WHERE qr_id = $1),
              last_scanned_at = (SELECT MAX(scanned_at) FROM qr_share_scans WHERE qr_id = $1) WHERE id = $1`, [row.id]);
    added.push(row.id);
  }
  if (added.length) ids.push((await audit('create', null, { qr_share_code_ids: added, reason: 'QR Studio samples (QR audit 2026-11-26)' })).rows[0].id);

  await client.query('COMMIT');
  console.log({ deleted: junkIds, rescanned: drift.map(d => d.id), samples_added: added, audit_ids: ids });
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('FAILED, rolled back:', e.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
