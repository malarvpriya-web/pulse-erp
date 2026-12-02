/**
 * esign-sample-data.mjs — clearly labelled "(Sample)" rows for the
 * e-Signatures pages (owner rule: 1–2 sample rows on every page; wipe junk,
 * never samples). Rebuild of 26–27 Nov 26.
 *
 *   node scripts/samples/esign-sample-data.mjs
 *
 * Goes through the running API (:5000) as admin@manifest.in, so the samples
 * obey the same rules as real data:
 *   · Templates     — "(Sample) Non-Disclosure Agreement" with its field layout
 *   · Sign & Send   — one draft request and one completed (signed) request
 *   · Document Vault — "(Sample) Quality Manual", plus the signed NDA, filed
 *                      automatically when it completed
 *   · My Signature  — "(Sample) IT Policy acknowledgement" waiting for the login
 * Idempotent: does nothing if the sample template already exists.
 * Remove: delete the rows whose name / title starts with "(Sample)".
 */
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import dotenv from 'dotenv';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const here = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.join(here, '../..');
dotenv.config({ path: path.join(BACKEND, '.env'), quiet: true });
const API = process.env.ESIGN_SAMPLE_API || 'http://localhost:5000/api/v1';
const EMAIL = process.env.ESIGN_SAMPLE_LOGIN || 'admin@manifest.in';

const mint = (email) => {
  const out = execSync('node scripts/e2e-mint-token.mjs', { cwd: BACKEND, env: { ...process.env, E2E_LOGIN_EMAIL: email }, encoding: 'utf8' });
  const a = JSON.parse(out.split('---E2E_AUTH_BEGIN---')[1].split('---E2E_AUTH_END---')[0]);
  if (a.user.email.toLowerCase() !== email.toLowerCase()) throw new Error(`minted ${a.user.email}, wanted ${email}`);
  return a.token;
};
async function call(token, method, url, body) {
  const isForm = body instanceof FormData;
  const r = await fetch(API + url, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(isForm ? {} : { 'Content-Type': 'application/json' }) }, body: body ? (isForm ? body : JSON.stringify(body)) : undefined });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(j)}`);
  return j;
}
async function pdf(title, paras) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText(title, { x: 56, y: 770, size: 18, font: bold, color: rgb(0.42, 0.25, 0.86) });
  page.drawText('SAMPLE DOCUMENT - for demonstration only', { x: 56, y: 748, size: 9, font, color: rgb(0.5, 0.5, 0.5) });
  let y = 710;
  for (const p of paras) { page.drawText(p, { x: 56, y, size: 11, font, maxWidth: 480, lineHeight: 15 }); y -= 60; }
  page.drawText('Signature: ______________________        Date: ______________', { x: 56, y: 150, size: 11, font });
  return new Blob([await doc.save()], { type: 'application/pdf' });
}

const db = new pg.Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
await db.connect();
try {
  const token = mint(EMAIL);

  // My Signature (27 Nov 26): one request waiting for the sample login itself,
  // so "Waiting for my signature" has something to open.
  const { rows: mineWaiting } = await db.query(`SELECT id FROM document_signings WHERE title = '(Sample) IT Policy acknowledgement' AND status IN ('pending','sent')`);
  if (!mineWaiting.length) {
    const pol = await pdf('(Sample) IT Policy acknowledgement', ['I have read the IT acceptable-use policy.', 'I will keep my password private and report lost devices at once.']);
    const pf = new FormData();
    pf.append('title', '(Sample) IT Policy acknowledgement'); pf.append('doc_type', 'Policy Acknowledgement');
    pf.append('recipient_name', 'Admin User'); pf.append('recipient_email', EMAIL);
    pf.append('file', pol, 'sample-it-policy.pdf');
    const req = (await call(token, 'POST', '/signatures', pf)).data;
    await call(token, 'POST', `/signatures/${req.id}/send`);
    console.log('waiting-for-me request', req.id);
  }

  const { rows: existing } = await db.query(`SELECT id FROM signature_templates WHERE name = '(Sample) Non-Disclosure Agreement' AND deleted_at IS NULL`);
  if (existing.length) console.log('Other samples already present.');
  else {

    // 1. Template with a field layout (signature + date for signer 1).
    const nda = await pdf('(Sample) Non-Disclosure Agreement', [
      'This agreement is between the Company and the Recipient named below.',
      'The Recipient will keep confidential all drawings, prices and designs shared.',
      'This obligation lasts for three years from the date of signing.',
    ]);
    const fd = new FormData();
    fd.append('name', '(Sample) Non-Disclosure Agreement');
    fd.append('doc_type', 'NDA');
    fd.append('description', 'Mutual NDA for vendors and partners — sample');
    fd.append('message', 'Please review and sign the NDA.');
    fd.append('expiry_days', '14');
    fd.append('fields_json', JSON.stringify([
      { field_type: 'signature', page: 1, x_ratio: 0.17, y_ratio: 0.79, w_ratio: 0.3, h_ratio: 0.045, signer_order: 1, label: 'Signature' },
      { field_type: 'date', page: 1, x_ratio: 0.62, y_ratio: 0.8, w_ratio: 0.18, h_ratio: 0.025, signer_order: 1, label: 'Date', required: false },
    ]));
    fd.append('file', nda, 'sample-nda.pdf');
    const tpl = (await call(token, 'POST', '/signatures/templates', fd)).data;
    console.log('template', tpl.id);

    // 2a. Draft request from the template.
    const draft = (await call(token, 'POST', `/signatures/templates/${tpl.id}/use`, {
      title: '(Sample) NDA — Sample Vendor Pvt Ltd', recipient_name: 'Sample Vendor Contact', recipient_email: 'sample.vendor@example.com',
    })).data;
    console.log('draft request', draft.id);

    // 2b. A completed one: send, then sign through the signer's own link.
    const done = (await call(token, 'POST', `/signatures/templates/${tpl.id}/use`, {
      title: '(Sample) NDA — Sample Partner LLP', recipient_name: 'Sample Partner', recipient_email: 'sample.partner@example.com',
    })).data;
    await call(token, 'POST', `/signatures/${done.id}/send`);
    const { rows: [s] } = await db.query(`SELECT sign_token FROM signature_signers WHERE signing_id = $1 AND signing_order = 1`, [done.id]);
    await call(null, 'POST', `/sign/${s.sign_token}/sign`, { signature_type: 'typed', typed_name: 'Sample Partner' });
    console.log('signed request', done.id);

    // 3. A Vault document.
    const manual = await pdf('(Sample) Quality Manual', ['Scope, responsibilities and the inspection plan.', 'Sample document for the Document Vault.']);
    const vf = new FormData();
    vf.append('file', manual, 'sample-quality-manual.pdf');
    vf.append('title', '(Sample) Quality Manual');
    vf.append('module_type', 'quality');
    vf.append('revision_label', 'Rev A');
    const v = await call(token, 'POST', '/document-master/upload', vf);
    console.log('vault document', v.data.id, v.stored_on_server ? '(kept on server)' : '(Drive)');
  }
  console.log('Done.');
} finally {
  await db.end();
}
