/**
 * One "(Sample)" vendor registration waiting in Vendor Center → Approvals.
 *
 * 30 Nov 26. Goes through the real public portal flow — submit → verify-email →
 * finalize — so it obeys the same duplicate and verification rules a supplier
 * meets. Outgoing email is not configured yet, so the one-time code is read
 * from the database here, standing in for the supplier's inbox. Mobile
 * verification is required only when an SMS gateway is configured.
 * Idempotent.
 *
 *   node scripts/samples/vendor-registration-sample.mjs
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, '../../.env'), quiet: true });
const API = process.env.PROC_SAMPLE_API || 'http://localhost:5000/api/v1';
const NAME = 'Coimbatore Precision Castings (Sample)';

async function call(method, url, body) {
  const r = await fetch(API + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(j)}`);
  return j;
}

const db = new pg.Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
await db.connect();
try {
  const { rows: ex } = await db.query(`SELECT id, status FROM vendor_registrations WHERE vendor_name = $1`, [NAME]);
  if (ex.length) { console.log(`Sample registration already present (status ${ex[0].status}) — nothing done.`); process.exit(0); }

  const reg = await call('POST', '/vendor-registration/submit', {
    vendor_name: NAME, vendor_type: 'Manufacturer', category: 'Raw Materials',
    contact_person: 'R. Senthil Kumar', email: 'sales@precision-castings.example', phone: '+919000000001',
    address: 'SIDCO Industrial Estate, Kurichi', city: 'Coimbatore', state: 'Tamil Nadu', country: 'India', postal_code: '641021',
    msme_status: true, year_established: 2009, employee_count: 85, annual_turnover: 120000000,
    bank_name: 'Indian Bank', account_number: '000000000000', ifsc: 'IDIB000C001',
  });
  const id = reg.registration_id;

  // Stand-in for the supplier's inbox until outgoing email is configured.
  const { rows: [otp] } = await db.query(`SELECT email_otp FROM vendor_registrations WHERE id = $1`, [id]);
  await call('POST', `/vendor-registration/${id}/verify-email`, { otp: otp.email_otp });
  if (reg.mobile_verification_required) {
    const { rows: [m] } = await db.query(`SELECT mobile_otp FROM vendor_registrations WHERE id = $1`, [id]);
    await call('POST', `/vendor-registration/${id}/verify-mobile`, { otp: m.mobile_otp });
  }
  const fin = await call('POST', `/vendor-registration/${id}/finalize`);
  console.log(`Created registration ${id} — status ${fin.registration?.status || fin.status || 'Submitted'}; mobile required: ${!!reg.mobile_verification_required}`);
} finally {
  await db.end();
}
