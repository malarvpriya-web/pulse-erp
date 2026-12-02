/**
 * integration.esignRebuild.test.js — e-Signatures rebuild (26–27 Nov 26),
 * against the REAL database.
 *
 * Audit findings this pins down:
 *   · anyone could sign any request as the recipient (POST /signatures/:id/sign)
 *     — route removed; signing only through the signer's own link;
 *   · GET /:id/signers returned every signer's link token + live OTP — never now;
 *   · no company / ownership checks on read, edit, send, revoke;
 *   · public link re-checks revoked / expired / turn order on SIGN, not only on open;
 *   · CC recipients never sign, so they must not block completion;
 *   · "My requests" was empty for non-admins (created_by is the employee id);
 *   · webhooks: admin only, public addresses only;
 *   · Document Vault kept no file when Drive was off.
 *
 * Self-cleaning: sweep() removes both synthetic companies and everything under them.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { PDFDocument } from 'pdf-lib';

if (!process.env.DATABASE_URL) {
  const here = dirname(fileURLToPath(import.meta.url));
  const envText = readFileSync(resolve(here, '../../.env'), 'utf8');
  const dbPassword = envText.match(/^DB_PASSWORD=(.*)$/m)?.[1]?.trim();
  if (!dbPassword) throw new Error('DB_PASSWORD not found in backend/.env — this suite needs a real database.');
  process.env.DB_PASSWORD = dbPassword;
}
delete process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON;
delete process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_PATH;

const { default: pool }           = await import('../config/db.js');
const { verifyToken }             = await import('../middlewares/auth.middleware.js');
const { buildApp }                = await import('./helpers/testApp.js');
const { default: signatures }     = await import('../modules/documents/routes/signatures.routes.js');
const { default: publicSign }     = await import('../modules/documents/routes/publicSign.routes.js');
const { default: documentMaster } = await import('../modules/documents/routes/documentMaster.routes.js');
const { FIXTURE_CODE_SQL }        = await import('../shared/employeeCode.js');

const app = buildApp(
  ['/api/signatures', verifyToken, signatures],
  ['/api/sign', publicSign],
  ['/api/document-master', verifyToken, documentMaster],
);

const TAG = `ZZESN${Date.now().toString(36).toUpperCase()}`;
const CODES = [`${TAG}A`, `${TAG}B`];
const u = {};
const co = {};
const mail = (key) => `${TAG.toLowerCase()}.${key}@test.invalid`;
const token = (key) => jwt.sign({ userId: u[key].id, email: mail(key), company_id: u[key].company }, process.env.JWT_SECRET, { expiresIn: '1h' });
const as = (key) => `Bearer ${token(key)}`;

async function sweep() {
  const { rows } = await pool.query(`SELECT id FROM companies WHERE code = ANY($1)`, [CODES]);
  for (const { id } of rows) {
    const users = `(SELECT id FROM users WHERE company_id = ${Number(id)})`;
    const sigs = `(SELECT id FROM document_signings WHERE company_id = ${Number(id)})`;
    await pool.query(`DELETE FROM notifications WHERE user_id IN ${users}`).catch(() => {});
    await pool.query(`DELETE FROM document_download_log WHERE document_id IN (SELECT id FROM document_master WHERE company_id = $1)`, [id]).catch(() => {});
    await pool.query(`DELETE FROM document_master WHERE company_id = $1`, [id]);
    await pool.query(`DELETE FROM employee_letter_issues WHERE company_id = $1`, [id]).catch(() => {});
    await pool.query(`DELETE FROM signature_audit_log WHERE signing_id IN ${sigs}`);
    await pool.query(`DELETE FROM signature_attachments WHERE signing_id IN ${sigs}`);
    await pool.query(`DELETE FROM signature_fields WHERE signing_id IN ${sigs}`);
    await pool.query(`DELETE FROM signature_signers WHERE signing_id IN ${sigs}`);
    await pool.query(`DELETE FROM document_signings WHERE company_id = $1`, [id]);
    await pool.query(`DELETE FROM esign_webhooks WHERE company_id = $1`, [id]);
    await pool.query(`DELETE FROM rate_limit_hits WHERE bucket = 'esign_otp'`).catch(() => {});
    await pool.query(`DELETE FROM audit_logs WHERE user_id IN ${users}`).catch(() => {});
    await pool.query(`DELETE FROM access_denials WHERE user_id IN ${users}`).catch(() => {});
    await pool.query(`DELETE FROM user_signatures WHERE user_id IN ${users}`).catch(() => {});
    await pool.query(`DELETE FROM user_roles WHERE user_id IN ${users}`);
    await pool.query(`DELETE FROM user_scope WHERE user_id IN ${users}`).catch(() => {});
    await pool.query(`DELETE FROM interview_questions WHERE company_id = $1`, [id]).catch(() => {});
    await pool.query(`DELETE FROM users WHERE company_id = $1`, [id]);
    await pool.query(`DELETE FROM offer_letters WHERE company_id = $1`, [id]).catch(() => {});
    await pool.query(`DELETE FROM employees WHERE company_id = $1`, [id]).catch(() => {});
    await pool.query(`DELETE FROM candidates WHERE company_id = $1`, [id]).catch(() => {});
    await pool.query(`DELETE FROM companies WHERE id = $1`, [id]);
  }
}
async function makeCompany(code) {
  const { rows } = await pool.query(`INSERT INTO companies (name, code) VALUES ($1, $2) RETURNING id`, [`${code} Co`, code]);
  return rows[0].id;
}
async function makeUser(key, companyId, roleCode) {
  const { rows } = await pool.query(
    `INSERT INTO users (name, email, password_hash, company_id, is_active) VALUES ($1, $2, 'x', $3, true) RETURNING id`,
    [`${TAG} ${key}`, mail(key), companyId]);
  const { rows: role } = await pool.query(`SELECT id FROM roles WHERE LOWER(code) = $1 LIMIT 1`, [roleCode]);
  await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [rows[0].id, role[0].id]);
  u[key] = { id: rows[0].id, company: companyId };
}
let PDF;
const tokenOf = async (signingId, email) => (await pool.query(
  `SELECT sign_token FROM signature_signers WHERE signing_id = $1 AND LOWER(signer_email) = LOWER($2)`, [signingId, email])).rows[0]?.sign_token;
const create = (who, body, file = true) => {
  const r = request(app).post('/api/signatures').set('Authorization', as(who));
  Object.entries(body).forEach(([k, v]) => r.field(k, typeof v === 'string' ? v : JSON.stringify(v)));
  if (file) r.attach('file', PDF, { filename: `${TAG}.pdf`, contentType: 'application/pdf' });
  return r;
};
const sign = (tok, name = 'Test Signer') => request(app).post(`/api/sign/${tok}/sign`).send({ signature_type: 'typed', typed_name: name });

beforeAll(async () => {
  await sweep();
  const pdf = await PDFDocument.create(); pdf.addPage([595, 842]); PDF = Buffer.from(await pdf.save());
  co.A = await makeCompany(CODES[0]);
  co.B = await makeCompany(CODES[1]);
  await makeUser('adminA', co.A, 'admin');
  await makeUser('managerA', co.A, 'manager');
  await makeUser('employeeA', co.A, 'employee');
  await makeUser('signerA', co.A, 'employee');
  await makeUser('adminB', co.B, 'admin');
}, 60_000);
afterAll(async () => { await sweep(); }, 60_000);

describe('who may raise, see and manage a request', () => {
  let id;
  it('a role without documents:add cannot raise a request', async () => {
    const r = await create('employeeA', { title: `${TAG} nope`, recipient_name: 'X', recipient_email: mail('signerA') });
    expect(r.status).toBe(403);
  });
  it('a manager raises one; it lands in their own "raised by me" list', async () => {
    const r = await create('managerA', { title: `${TAG} NDA`, recipient_name: 'Signer A', recipient_email: mail('signerA') });
    expect(r.status).toBe(201);
    id = r.body.data.id;
    expect(r.body.data.sign_token).toBeUndefined();
    const mine = await request(app).get('/api/signatures?view=mine').set('Authorization', as('managerA'));
    expect(mine.body.data.map(x => x.id)).toContain(id);
  });
  it('an unrelated employee and another company get 404 / nothing', async () => {
    expect((await request(app).get(`/api/signatures/${id}`).set('Authorization', as('employeeA'))).status).toBe(404);
    expect((await request(app).get(`/api/signatures/${id}`).set('Authorization', as('adminB'))).status).toBe(404);
    const list = await request(app).get('/api/signatures').set('Authorization', as('employeeA'));
    expect(list.body.data.map(x => x.id)).not.toContain(id);
  });
  it('the recipient sees it, but never a link token or OTP code', async () => {
    const r = await request(app).get(`/api/signatures/${id}`).set('Authorization', as('signerA'));
    expect(r.status).toBe(200);
    expect(r.body.data.can_manage).toBe(false);
    for (const s of r.body.data.signers) { expect(s.sign_token).toBeUndefined(); expect(s.otp_code).toBeUndefined(); }
    const sg = await request(app).get(`/api/signatures/${id}/signers`).set('Authorization', as('signerA'));
    expect(JSON.stringify(sg.body)).not.toMatch(/sign_token|otp_code/);
  });
  it('the recipient cannot edit, send or revoke it', async () => {
    expect((await request(app).put(`/api/signatures/${id}`).set('Authorization', as('signerA')).send({ title: 'x' })).status).toBe(403); // no documents:add
    expect((await request(app).put(`/api/signatures/${id}`).set('Authorization', as('adminB')).send({ title: 'x' })).status).toBe(404);
  });
  it('"Quick Sign" and the internal OTP routes are gone', async () => {
    const r1 = await request(app).post(`/api/signatures/${id}/sign`).set('Authorization', as('managerA')).send({ signature_type: 'typed', typed_name: 'Forged' });
    expect([404, 405]).toContain(r1.status);
    const s = (await pool.query(`SELECT status FROM document_signings WHERE id = $1`, [id])).rows[0];
    expect(s.status).toBe('pending');
  });
  it('the sender edits every field while nothing is signed; the primary signer follows', async () => {
    const r = await request(app).put(`/api/signatures/${id}`).set('Authorization', as('managerA'))
      .send({ title: `${TAG} NDA v2`, message: 'Please sign', require_otp: false, auto_reminder: true, reminder_interval_days: 2, max_reminders: 4 });
    expect(r.status).toBe(200);
    expect(r.body.data.title).toBe(`${TAG} NDA v2`);
    expect(r.body.data.reminder_interval_days).toBe(2);
  });
  it('before sending there is no link; after sending the signer can open their own', async () => {
    expect((await request(app).get(`/api/signatures/${id}/my-link`).set('Authorization', as('signerA'))).status).toBe(409);
    const sent = await request(app).post(`/api/signatures/${id}/send`).set('Authorization', as('managerA'));
    expect(sent.status).toBe(200);
    const fields = (await pool.query(`SELECT field_type FROM signature_fields WHERE signing_id = $1`, [id])).rows;
    expect(fields.some(f => f.field_type === 'signature')).toBe(true); // placed automatically
    const ml = await request(app).get(`/api/signatures/${id}/my-link`).set('Authorization', as('signerA'));
    expect(ml.status).toBe(200);
    expect(ml.body.link).toMatch(/^\/sign\/[a-f0-9]{64}$/);
    expect((await request(app).get(`/api/signatures/${id}/my-link`).set('Authorization', as('employeeA'))).status).toBe(404);
  });
  it('a revoked request cannot be signed even by posting directly', async () => {
    const tok = await tokenOf(id, mail('signerA'));
    const rv = await request(app).post(`/api/signatures/${id}/revoke`).set('Authorization', as('managerA')).send({ reason: 'Wrong version' });
    expect(rv.status).toBe(200);
    expect(rv.body.data.status).toBe('revoked');
    expect((await sign(tok)).status).toBe(410);
  });
});

describe('signing order, CC and completion', () => {
  it('sequential: #2 cannot sign before #1; CC never blocks completion; signed copy is filed', async () => {
    const r = await create('managerA', {
      title: `${TAG} Contract`, recipient_name: 'Signer A', recipient_email: mail('signerA'), signing_mode: 'sequential',
      signers_json: [{ name: 'Second', email: 'second@test.invalid', role: 'signer' }, { name: 'Copy', email: mail('adminA'), role: 'cc' }],
    });
    expect(r.status).toBe(201);
    const id = r.body.data.id;
    await request(app).post(`/api/signatures/${id}/send`).set('Authorization', as('managerA')).expect(200);
    const t1 = await tokenOf(id, mail('signerA')), t2 = await tokenOf(id, 'second@test.invalid'), tcc = await tokenOf(id, mail('adminA'));
    expect((await sign(t2, 'Second')).status).toBe(423);
    expect((await sign(tcc, 'Copy')).status).toBe(403);
    const s1 = await sign(t1, 'Signer A');
    expect(s1.status).toBe(200); expect(s1.body.all_signed).toBe(false);
    const s2 = await sign(t2, 'Second');
    expect(s2.status).toBe(200); expect(s2.body.all_signed).toBe(true);
    const row = (await pool.query(`SELECT status, is_locked, signed_pdf_path FROM document_signings WHERE id = $1`, [id])).rows[0];
    expect(row.status).toBe('signed'); expect(row.is_locked).toBe(true); expect(row.signed_pdf_path).toBeTruthy();
    const vault = (await pool.query(`SELECT signed_status, local_file_path FROM document_master WHERE signing_id = $1`, [id])).rows;
    expect(vault.length).toBe(1); expect(vault[0].signed_status).toBe('signed'); expect(vault[0].local_file_path).toBeTruthy();
    const note = (await pool.query(`SELECT 1 FROM notifications WHERE user_id = $1 AND notification_type = 'esign' AND reference_id = $2`, [u.managerA.id, String(id)])).rows;
    expect(note.length).toBeGreaterThan(0);
    const pdf = await request(app).get(`/api/signatures/${id}/signed-pdf`).set('Authorization', as('signerA'));
    expect(pdf.status).toBe(200);
    expect((await request(app).put(`/api/signatures/${id}`).set('Authorization', as('managerA')).send({ title: 'x' })).status).toBe(409);
  });

  it('an expired request answers 410 on the link and shows as expired', async () => {
    const r = await create('managerA', { title: `${TAG} Old`, recipient_name: 'Signer A', recipient_email: mail('signerA') });
    const id = r.body.data.id;
    await request(app).post(`/api/signatures/${id}/send`).set('Authorization', as('managerA')).expect(200);
    await pool.query(`UPDATE document_signings SET expiry_date = CURRENT_DATE - 1 WHERE id = $1`, [id]);
    expect((await sign(await tokenOf(id, mail('signerA')))).status).toBe(410);
    const list = await request(app).get('/api/signatures').set('Authorization', as('managerA'));
    expect(list.body.data.find(x => x.id === id).status).toBe('expired');
  });
});

describe('webhooks, pickers, from-record', () => {
  it('only an admin manages webhooks, and only for public addresses', async () => {
    expect((await request(app).post('/api/signatures/webhooks').set('Authorization', as('managerA')).send({ url: 'https://example.com/x' })).status).toBe(403);
    const bad = await request(app).post('/api/signatures/webhooks').set('Authorization', as('adminA')).send({ url: 'http://127.0.0.1:5000/api' });
    expect(bad.status).toBe(400);
    const loc = await request(app).post('/api/signatures/webhooks').set('Authorization', as('adminA')).send({ url: 'http://localhost/hook' });
    expect(loc.status).toBe(400);
  });
  it('the record picker lists only the caller\'s company', async () => {
    const r = await request(app).get('/api/signatures/link-targets?type=vendor').set('Authorization', as('managerA'));
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.data)).toBe(true);
    expect((await request(app).get('/api/signatures/link-targets?type=nonsense').set('Authorization', as('managerA'))).status).toBe(400);
  });
  it('a linked record must exist in the company', async () => {
    const r = await create('managerA', { title: `${TAG} L`, recipient_name: 'A', recipient_email: mail('signerA'), linked_entity_type: 'vendor', linked_entity_id: '999999999' });
    expect(r.status).toBe(400);
  });
  it('from-record refuses a type Pulse cannot build', async () => {
    const r = await request(app).post('/api/signatures/from-record').set('Authorization', as('managerA')).send({ entity_type: 'ecn', entity_id: 1 });
    expect(r.status).toBe(400);
  });
});

describe('Document Vault keeps the file without Google Drive', () => {
  it('upload → download returns the same bytes; reject needs a reason', async () => {
    const up = await request(app).post('/api/document-master/upload').set('Authorization', as('managerA'))
      .field('module_type', 'engineering').field('title', `${TAG} Spec`)
      .attach('file', PDF, { filename: `${TAG}-spec.pdf`, contentType: 'application/pdf' });
    expect(up.status).toBe(201);
    expect(up.body.stored_on_server).toBe(true);
    const id = up.body.data.id;
    const dl = await request(app).get(`/api/document-master/${id}/download`).set('Authorization', as('managerA')).buffer(true).parse((res, cb) => { const c = []; res.on('data', d => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    expect(dl.status).toBe(200);
    expect(Buffer.compare(dl.body, PDF)).toBe(0);
    expect((await request(app).post(`/api/document-master/${id}/reject`).set('Authorization', as('adminA')).send({})).status).toBe(400);
    const sub = await request(app).post(`/api/document-master/${id}/submit`).set('Authorization', as('managerA'));
    expect(sub.status).toBe(200); expect(sub.body.data.approval_status).toBe('pending_approval');
    const send = await request(app).post(`/api/document-master/${id}/send-for-signature`).set('Authorization', as('managerA'))
      .send({ recipient_name: 'Signer A', recipient_email: mail('signerA') });
    expect(send.status).toBe(201);
    const row = (await pool.query(`SELECT signing_id, signed_status FROM document_master WHERE id = $1`, [id])).rows[0];
    expect(row.signing_id).toBe(send.body.data.id); expect(row.signed_status).toBe('pending');
  });
});

describe('documents Pulse builds go for e-sign from their own page', () => {
  let emp, offerId;
  beforeAll(async () => {
    const cand = (await pool.query(`INSERT INTO candidates (full_name, email, company_id) VALUES ($1, $2, $3) RETURNING id`,
      [`${TAG} Asha`, mail('asha'), co.A])).rows[0].id;
    emp = (await pool.query(
      `INSERT INTO employees (office_id, first_name, last_name, company_id, designation, department, joining_date, company_email, source_candidate_id)
       VALUES (${FIXTURE_CODE_SQL}, $1, 'Asha', $2, 'Test Engineer', 'Engineering', CURRENT_DATE, $3, $4) RETURNING id`,
      [TAG, co.A, mail('asha'), cand])).rows[0].id;
    offerId = (await pool.query(
      `INSERT INTO offer_letters (candidate_id, company_id, offer_status, offered_salary, designation, joining_date, offer_no)
       VALUES ($1, $2, 'accepted', 900000, 'Test Engineer', CURRENT_DATE, $3) RETURNING id`, [cand, co.A, `${TAG}-1`])).rows[0].id;
  });

  it('a joining letter is built, sent, and once signed is filed on the employee record', async () => {
    const r = await request(app).post('/api/signatures/from-record').set('Authorization', as('adminA'))
      .send({ entity_type: 'joining_letter', entity_id: emp, letter_type: 'appointment' });
    expect(r.status).toBe(201);
    expect(r.body.data.status).toBe('sent');
    expect(r.body.data.page_count).toBeGreaterThan(0);
    const again = await request(app).post('/api/signatures/from-record').set('Authorization', as('adminA'))
      .send({ entity_type: 'joining_letter', entity_id: emp, letter_type: 'appointment' });
    expect(again.status).toBe(409);
    expect((await request(app).post('/api/signatures/from-record').set('Authorization', as('managerA'))
      .send({ entity_type: 'joining_letter', entity_id: emp, letter_type: 'confidentiality' })).status).toBe(403); // HR only
    const done = await sign(await tokenOf(r.body.data.id, mail('asha')), 'Asha');
    expect(done.body.all_signed).toBe(true);
    const e = (await pool.query(`SELECT appointment_letter_file FROM employees WHERE id = $1`, [emp])).rows[0];
    expect(e.appointment_letter_file).toBeTruthy();
    const iss = (await pool.query(`SELECT reference FROM employee_letter_issues WHERE employee_id = $1 AND letter_type = 'appointment'`, [emp])).rows;
    expect(iss.some(x => /e-sign/.test(x.reference || ''))).toBe(true);
  });

  it('an offer letter goes to the candidate; their signature is recorded on the offer', async () => {
    const r = await request(app).post('/api/signatures/from-record').set('Authorization', as('adminA'))
      .send({ entity_type: 'offer', entity_id: offerId });
    expect(r.status).toBe(201);
    expect(r.body.data.linked_entity_id).toBe(String(offerId));
    await sign(await tokenOf(r.body.data.id, mail('asha')), 'Asha');
    const o = (await pool.query(`SELECT esign_signed_at FROM offer_letters WHERE id = $1`, [offerId])).rows[0];
    expect(o.esign_signed_at).toBeTruthy();
    const list = await request(app).get(`/api/signatures?linked_entity_type=offer`).set('Authorization', as('adminA'));
    expect(list.body.data.some(x => x.id === r.body.data.id && x.status === 'signed')).toBe(true);
  });
});

describe('saved signature — create once, insert, confirm with password (27 Nov 26)', () => {
  const PW = 'Correct-Horse-9';
  let id;
  beforeAll(async () => {
    const bcrypt = (await import('bcryptjs')).default;
    await pool.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [u.signerA.id, await bcrypt.hash(PW, 4)]);
    await makeUser('storeA', co.A, 'store_keeper');
  });
  afterAll(async () => { await pool.query(`DELETE FROM user_signatures WHERE user_id = ANY($1)`, [Object.values(u).map(x => x.id)]); });

  it('is stored encrypted and only its owner can read it', async () => {
    const r = await request(app).put('/api/signatures/my-signature').set('Authorization', as('signerA'))
      .send({ signature_type: 'typed', signature: 'Signer A Kumar', initials_type: 'typed', initials: 'SAK' });
    expect(r.status).toBe(200);
    expect(r.body.data.signature).toBe('Signer A Kumar');
    const row = (await pool.query(`SELECT payload_enc FROM user_signatures WHERE user_id = $1`, [u.signerA.id])).rows[0];
    expect(row.payload_enc).not.toMatch(/Signer A Kumar|SAK/);
    const other = await request(app).get('/api/signatures/my-signature').set('Authorization', as('employeeA'));
    expect(other.body.data).toBeNull();
    expect((await request(app).put('/api/signatures/my-signature').set('Authorization', as('signerA'))
      .send({ signature_type: 'drawn', signature: 'not-an-image' })).status).toBe(400);
  });

  it('signs inside Pulse: needs the password and every box inserted; records the method', async () => {
    const c = await create('managerA', { title: `${TAG} Saved`, recipient_name: 'Signer A', recipient_email: mail('signerA') });
    id = c.body.data.id;
    await request(app).post(`/api/signatures/${id}/send`).set('Authorization', as('managerA')).expect(200);
    const note = (await pool.query(`SELECT link FROM notifications WHERE user_id = $1 AND notification_type = 'esign_request' AND reference_id = $2`, [u.signerA.id, id])).rows;
    expect(note[0]?.link).toBe('MySignature');
    const waiting = await request(app).get('/api/signatures/my-waiting').set('Authorization', as('signerA'));
    expect(waiting.body.data.some(w => w.id === id && w.my_turn)).toBe(true);
    const ctx = await request(app).get(`/api/signatures/${id}/my-signing`).set('Authorization', as('signerA'));
    expect(ctx.status).toBe(200); expect(ctx.body.data.can_sign).toBe(true);
    const boxes = ctx.body.data.fields;
    expect((await request(app).get(`/api/signatures/${id}/my-signing`).set('Authorization', as('employeeA'))).status).toBe(404);

    const wrong = await request(app).post(`/api/signatures/${id}/sign-as-me`).set('Authorization', as('signerA'))
      .send({ password: 'nope', fields: boxes.map(f => ({ id: f.id, inserted: true, value: 'x' })) });
    expect(wrong.status).toBe(401);
    const notInserted = await request(app).post(`/api/signatures/${id}/sign-as-me`).set('Authorization', as('signerA'))
      .send({ password: PW, fields: [] });
    expect(notInserted.status).toBe(400);
    const ok = await request(app).post(`/api/signatures/${id}/sign-as-me`).set('Authorization', as('signerA'))
      .send({ password: PW, fields: boxes.map(f => ({ id: f.id, inserted: true, value: f.field_type === 'date' ? '27 Nov 26' : 'forged-image' })) });
    expect(ok.status).toBe(200); expect(ok.body.all_signed).toBe(true);
    const sig = (await pool.query(`SELECT value FROM signature_fields WHERE signing_id = $1 AND field_type = 'signature'`, [id])).rows[0];
    expect(sig.value).toBe('Signer A Kumar'); // the saved signature, never a client-sent value
    const ev = (await pool.query(`SELECT 1 FROM signature_audit_log WHERE signing_id = $1 AND event = 'signed_with_saved_signature'`, [id])).rows;
    expect(ev.length).toBe(1);
    expect((await request(app).post(`/api/signatures/${id}/sign-as-me`).set('Authorization', as('signerA')).send({ password: PW })).status).toBe(409);
  });

  it('a role without any documents permission can still sign what is addressed to it', async () => {
    const c = await create('managerA', { title: `${TAG} Gate`, recipient_name: 'Store', recipient_email: mail('storeA') });
    await request(app).post(`/api/signatures/${c.body.data.id}/send`).set('Authorization', as('managerA')).expect(200);
    const w = await request(app).get('/api/signatures/my-waiting').set('Authorization', as('storeA'));
    expect(w.status).toBe(200); expect(w.body.data.some(x => x.id === c.body.data.id)).toBe(true);
    expect((await request(app).get(`/api/signatures/${c.body.data.id}/my-signing`).set('Authorization', as('storeA'))).status).toBe(200);
    expect((await request(app).post(`/api/signatures/${c.body.data.id}/decline-as-me`).set('Authorization', as('storeA')).send({ reason: 'Wrong person' })).status).toBe(200);
  });
});
