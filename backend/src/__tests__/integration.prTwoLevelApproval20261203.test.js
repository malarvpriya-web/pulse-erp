/**
 * Purchase requests: manager first, then super admin (3 Dec 26, owner).
 * Real database (test DB only), on a company of this suite's own.
 *
 *  — with the switch on, a manager's approval is step 1: the request stays
 *    pending, marked manager-approved; a second manager cannot finish it;
 *  — the super admin's approval makes it approved — after a manager, or alone
 *    (a company with no managers yet);
 *  — with the switch off, one approval is enough (as before).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

if (!process.env.DATABASE_URL) {
  const here = dirname(fileURLToPath(import.meta.url));
  const envText = readFileSync(resolve(here, '../../.env'), 'utf8');
  const dbPassword = envText.match(/^DB_PASSWORD=(.*)$/m)?.[1]?.trim();
  if (!dbPassword) throw new Error('DB_PASSWORD not found in backend/.env — this suite needs a real database.');
  process.env.DB_PASSWORD = dbPassword;
}

const { default: pool }       = await import('../config/db.js');
const { default: procRouter } = await import('../modules/procurement/routes/procurement.routes.js');

const TAG = 'ZZPR2L';
const CO  = 9991803;    // this suite's own company (outside the 9999xx registry, which is full)
const RAISER = 2, MANAGER = 3, MANAGER2 = 1;

function appAs({ roles = ['procurement_manager'], userId, employeeId }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { userId, roles, company_id: CO, employee_id: employeeId };
    req.scope = { company_id: CO };
    next();
  });
  app.use('/api/procurement', procRouter);
  return app;
}
const raiser   = appAs({ userId: RAISER, employeeId: RAISER });
const manager  = appAs({ userId: MANAGER, employeeId: MANAGER });
const manager2 = appAs({ userId: MANAGER2, employeeId: MANAGER2 });
const owner    = appAs({ roles: ['super_admin'], userId: 848, employeeId: null });

async function sweep() {
  await pool.query(`DELETE FROM purchase_request_items WHERE pr_id IN (SELECT id FROM purchase_requests WHERE notes LIKE $1)`, [`%${TAG}%`]);
  await pool.query(`DELETE FROM purchase_requests WHERE notes LIKE $1`, [`%${TAG}%`]);
}
async function raisePr() {
  const res = await request(raiser).post('/api/procurement/purchase-requests').send({
    notes: `${TAG} two-level`, request_date: new Date().toISOString().slice(0, 10),
    items: [{ item_name: `${TAG} widget`, quantity: 1, expected_price: 20000 }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await request(raiser).patch(`/api/procurement/purchase-requests/${res.body.id}/submit`).send({});
  return res.body;
}
const statusOf = async (id) => (await pool.query(`SELECT status, manager_approved_at FROM purchase_requests WHERE id = $1`, [id])).rows[0];
const setSwitch = (on) => pool.query(
  `INSERT INTO procurement_settings (company_id, pr_two_level_approval, auto_approve_below, l1_approval_limit, l2_approval_limit, cfo_approval_above)
   VALUES ($1, $2, 5000, 25000, 100000, 500000)
   ON CONFLICT (company_id) DO UPDATE SET pr_two_level_approval = EXCLUDED.pr_two_level_approval`, [CO, on]);

beforeAll(async () => {
  await sweep();
  await pool.query(`INSERT INTO companies (id, name, code) VALUES ($1, 'ZZPR2L tenant', 'ZZPR2L3') ON CONFLICT (id) DO NOTHING`, [CO]);
  await setSwitch(true);
});
afterAll(async () => {
  await sweep();
  await pool.query(`DELETE FROM procurement_settings WHERE company_id = $1`, [CO]);
});

describe('two-level approval on', () => {
  it('a manager approves step 1; the request waits for the super admin', async () => {
    const pr = await raisePr();
    const r = await request(manager).put(`/api/procurement/purchase-requests/${pr.id}/approve`).send({});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.stage).toBe('awaiting_super_admin');
    const s = await statusOf(pr.id);
    expect(s.status).toBe('pending_approval');
    expect(s.manager_approved_at).not.toBeNull();
    // A second manager cannot finish it.
    const again = await request(manager2).put(`/api/procurement/purchase-requests/${pr.id}/approve`).send({});
    expect(again.status).toBe(409);
    // The super admin does.
    const fin = await request(owner).put(`/api/procurement/purchase-requests/${pr.id}/approve`).send({});
    expect(fin.status, JSON.stringify(fin.body)).toBe(200);
    expect((await statusOf(pr.id)).status).toBe('approved');
  });

  it('the super admin can approve alone (no managers yet)', async () => {
    const pr = await raisePr();
    const r = await request(owner).put(`/api/procurement/purchase-requests/${pr.id}/approve`).send({});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await statusOf(pr.id)).status).toBe('approved');
  });
});

describe('two-level approval off', () => {
  it('one approval is enough', async () => {
    await setSwitch(false);
    const pr = await raisePr();
    const r = await request(manager).put(`/api/procurement/purchase-requests/${pr.id}/approve`).send({});
    expect(r.status).toBe(200);
    expect((await statusOf(pr.id)).status).toBe('approved');
  });
});
