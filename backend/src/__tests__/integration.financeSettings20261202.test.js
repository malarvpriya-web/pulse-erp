/**
 * Finance → Settings, 2 Dec 26, against the real database (test DB only).
 *
 *  —  POST /settings/finance stores only the keys something reads
 *     (require_narration, gst_rounding) plus Period Closing's lock_date. The
 *     old page saved ~40 keys nobody read — including payment-gateway secrets
 *     in clear JSONB — and those are no longer stored.
 *  —  gst_rounding is validated.
 *  —  "Require narration" applies to an edited draft too: it was checked on
 *     create only, so a blank-narration draft could be edited around it.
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

const { default: pool }          = await import('../config/db.js');
const { verifyToken }            = await import('../middlewares/auth.middleware.js');
const { requireCompanyScope }    = await import('../shared/scope.js');
const { buildApp }               = await import('./helpers/testApp.js');
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser } = await import('./helpers/isolatedCompany.js');
const { default: accountingRoutes } = await import('../modules/finance/accounting.routes.js');
const { default: settingsRoutes }   = await import('../modules/admin/settings-status.routes.js');

const app = buildApp(
  ['/api/accounting', verifyToken, requireCompanyScope, accountingRoutes],
  ['/api/settings', verifyToken, settingsRoutes],
);

const PREFIX = 'ZZFS02';
let co, owner;
const call = (method, path, body) => {
  const r = request(app)[method](path).set('Authorization', `Bearer ${owner.token()}`);
  return body ? r.send(body) : r;
};
const acc = async (code) => (await pool.query(
  `SELECT id FROM chart_of_accounts WHERE code = $1 AND is_active AND deleted_at IS NULL ORDER BY company_id NULLS FIRST LIMIT 1`, [code])).rows[0].id;
const stored = async () => (await pool.query(
  `SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'finance'`, [co.companyId])).rows[0]?.settings;

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM audit_logs WHERE company_id = $1`);
  await q(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE company_id = $1)`);
  await q(`DELETE FROM journal_entries WHERE company_id = $1`);
  await q(`DELETE FROM company_settings WHERE company_id = $1 AND module = 'finance'`);
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co    = await createIsolatedCompany(pool, PREFIX);
  owner = await addUser(pool, co, { label: 'owner', roleCode: 'super_admin' });
});

afterAll(async () => {
  if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); }
});

describe('Finance settings store', () => {
  it('keeps only the live keys — dead keys and gateway secrets are not stored', async () => {
    const r = await call('post', '/api/settings/finance', {
      require_narration: true, gst_rounding: 'floor',
      pg_key_secret: 'sk_live_should_not_be_stored', composition_scheme: true, gstin: '29AABCM1234A1Z5',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const s = await stored();
    expect(Object.keys(s).sort()).toEqual(['gst_rounding', 'lock_date', 'require_narration']);
    expect(s).toMatchObject({ require_narration: true, gst_rounding: 'floor' });
    expect(JSON.stringify(s)).not.toContain('sk_live');
  });

  it('a partial save keeps the other live key', async () => {
    expect((await call('post', '/api/settings/finance', { require_narration: false })).status).toBe(200);
    expect(await stored()).toMatchObject({ require_narration: false, gst_rounding: 'floor' });
  });

  it('refuses an unknown GST rounding method', async () => {
    const r = await call('post', '/api/settings/finance', { gst_rounding: 'bankers' });
    expect(r.status).toBe(422);
    expect((await stored()).gst_rounding).toBe('floor');
  });
});

describe('Require narration', () => {
  it('is enforced when a draft is edited, not only when it is created', async () => {
    const [cash, sales] = [await acc('1001'), await acc('4001')];
    const lines = (n) => [
      { account_id: cash,  debit: 100, credit: 0, narration: n },
      { account_id: sales, debit: 0, credit: 100, narration: n },
    ];
    const today = new Date().toISOString().slice(0, 10);

    // Rule off: a blank-narration draft is accepted.
    const draft = await call('post', '/api/accounting/journal-entries', { entry_date: today, description: `${PREFIX} v`, department: 'General', lines: lines('') });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);

    expect((await call('post', '/api/settings/finance', { require_narration: true })).status).toBe(200);

    const created = await call('post', '/api/accounting/journal-entries', { entry_date: today, description: `${PREFIX} v2`, lines: lines('') });
    expect(created.status).toBe(400);
    expect(created.body.code).toBe('NARRATION_REQUIRED');

    const edited = await call('put', `/api/accounting/journal-entries/${draft.body.id}`, { entry_date: today, description: `${PREFIX} v`, lines: lines('  ') });
    expect(edited.status).toBe(400);
    expect(edited.body.code).toBe('NARRATION_REQUIRED');

    const fixed = await call('put', `/api/accounting/journal-entries/${draft.body.id}`, { entry_date: today, description: `${PREFIX} v`, lines: lines('Cash sale') });
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
  });
});
