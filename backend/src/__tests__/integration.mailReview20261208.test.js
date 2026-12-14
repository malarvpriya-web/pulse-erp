/**
 * Mail Review (08 Dec 26) — the owner's archive of company e-mail IDs.
 *   · super admin only: an admin is refused on every route;
 *   · the Google key must be a service-account key and is never sent back;
 *   · an e-mail ID is added once; a copied message is stored once, and a later
 *     "deleted in mailbox" mark sticks;
 *   · reading filters by direction / words / person / deleted; every look is
 *     written to the access log.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import request from 'supertest';

const here = dirname(fileURLToPath(import.meta.url));
if (!process.env.DATABASE_URL) {
  const envText = readFileSync(resolve(here, '../../.env'), 'utf8');
  const dbPassword = envText.match(/^DB_PASSWORD=(.*)$/m)?.[1]?.trim();
  if (!dbPassword) throw new Error('DB_PASSWORD not found in backend/.env — this suite needs a real database.');
  process.env.DB_PASSWORD = dbPassword;
}

const { default: pool }               = await import('../config/db.js');
const { verifyToken, allowRoles }     = await import('../middlewares/auth.middleware.js');
const { requireCompanyScope }         = await import('../shared/scope.js');
const { buildApp }                    = await import('./helpers/testApp.js');
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser } = await import('./helpers/isolatedCompany.js');
const { default: mailReviewRoutes }   = await import('../modules/mailreview/mailReview.routes.js');
const { storeMessage }                = await import('../modules/mailreview/mailReview.service.js');

const app = buildApp(['/api/mail-review', verifyToken, requireCompanyScope, allowRoles('super_admin'), mailReviewRoutes]);
const PREFIX = 'ZZMRV';
let co; const U = {};
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM mail_review_access_log WHERE company_id = $1`);
  await q(`DELETE FROM mail_review_messages WHERE company_id = $1`);
  await q(`DELETE FROM mail_review_accounts WHERE company_id = $1`);
  await q(`DELETE FROM mail_review_settings WHERE company_id = $1`);
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
  U.admin = co;                                                     // role admin
  U.owner = await addUser(pool, co, { label: 'owner', roleCode: 'super_admin' });
}, 60000);
afterAll(async () => { if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); } });

describe('Mail Review', () => {
  it('refuses everyone but super admin', async () => {
    for (const [m, p] of [['get', '/api/mail-review/accounts'], ['get', '/api/mail-review/settings'], ['get', '/api/mail-review/access-log'], ['post', '/api/mail-review/accounts']]) {
      expect((await call(U.admin, m, p)).status).toBe(403);
    }
    expect((await call(U.owner, 'get', '/api/mail-review/accounts')).status).toBe(200);
  });

  it('takes only a service-account key and never sends it back', async () => {
    expect((await call(U.owner, 'put', '/api/mail-review/settings').send({ service_account_json: '{"x":1}' })).status).toBe(400);
    const r = await call(U.owner, 'put', '/api/mail-review/settings').send({
      service_account_json: JSON.stringify({ type: 'service_account', client_email: 'pulse@zz.iam.gserviceaccount.com', private_key: 'PRIVATE-KEY-ZZ', client_id: '123' }),
      domain: 'manifest.in',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const s = await call(U.owner, 'get', '/api/mail-review/settings');
    expect(s.body.google).toMatchObject({ connected: true, client_email: 'pulse@zz.iam.gserviceaccount.com', client_id: '123', domain: 'manifest.in' });
    expect(JSON.stringify(s.body)).not.toContain('PRIVATE-KEY-ZZ');
  });

  it('adds an e-mail ID once, stores a message once, and filters and logs every look', async () => {
    const a = await call(U.owner, 'post', '/api/mail-review/accounts').send({ address: 'Ravi@Manifest-ZZ.in', person_name: 'Ravi' });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect((await call(U.owner, 'post', '/api/mail-review/accounts').send({ address: 'ravi@manifest-zz.in' })).status).toBe(409);
    expect((await call(U.owner, 'post', '/api/mail-review/accounts').send({ address: 'not-an-id' })).status).toBe(400);
    const acc = await one(`SELECT * FROM mail_review_accounts WHERE id = $1`, [a.body.data.id]);

    const parsed = (subject, from, to) => ({ subject, text: `Body of ${subject}`, messageId: `<${subject}@zz>`, from: { value: [{ address: from, name: 'X' }] }, to: { value: [{ address: to }] }, attachments: [{ filename: 'price.pdf' }] });
    expect(await storeMessage(acc, parsed('Price list for competitor', 'ravi@manifest-zz.in', 'friend@rival-zz.com'), { providerId: 'g1', direction: 'sent' })).toBe(true);
    expect(await storeMessage(acc, parsed('Price list for competitor', 'ravi@manifest-zz.in', 'friend@rival-zz.com'), { providerId: 'g1', direction: 'sent' })).toBe(false);
    await storeMessage(acc, parsed('Order confirmation', 'buyer@cust-zz.com', 'ravi@manifest-zz.in'), { providerId: 'g2', direction: 'received' });
    await storeMessage(acc, parsed('Price list for competitor', 'ravi@manifest-zz.in', 'friend@rival-zz.com'), { providerId: 'g1', direction: 'sent', deleted: true });
    expect((await one(`SELECT deleted_in_mailbox FROM mail_review_messages WHERE account_id = $1 AND provider_id = 'g1'`, [acc.id])).deleted_in_mailbox).toBe(true);

    const all = await call(U.owner, 'get', `/api/mail-review/accounts/${acc.id}/messages`);
    expect(all.body.total).toBe(2);
    expect((await call(U.owner, 'get', `/api/mail-review/accounts/${acc.id}/messages`).query({ direction: 'sent' })).body.total).toBe(1);
    expect((await call(U.owner, 'get', `/api/mail-review/accounts/${acc.id}/messages`).query({ person: 'rival-zz.com' })).body.total).toBe(1);
    expect((await call(U.owner, 'get', `/api/mail-review/accounts/${acc.id}/messages`).query({ search: 'competitor' })).body.total).toBe(1);
    expect((await call(U.owner, 'get', `/api/mail-review/accounts/${acc.id}/messages`).query({ deleted: '1' })).body.total).toBe(1);

    const msg = await call(U.owner, 'get', `/api/mail-review/messages/${all.body.data[0].id}`);
    expect(msg.status).toBe(200);
    expect(msg.body.data.attachment_names).toEqual(['price.pdf']);
    const log = await call(U.owner, 'get', '/api/mail-review/access-log');
    const actions = log.body.data.map(l => l.action);
    expect(actions).toEqual(expect.arrayContaining(['add_address', 'open_mailbox', 'search', 'open_message', 'settings']));

    const rm = await call(U.owner, 'delete', `/api/mail-review/accounts/${acc.id}`);
    expect(rm.status).toBe(200);
    expect((await one(`SELECT COUNT(*)::int AS n FROM mail_review_messages WHERE account_id = $1`, [acc.id])).n).toBe(2);   // copies kept
  });
});
