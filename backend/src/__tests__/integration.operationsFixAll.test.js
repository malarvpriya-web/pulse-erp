/**
 * integration.operationsFixAll.test.js — the Operations views and settings
 * after the 15 Dec 26 fix-all, against the REAL database with the router
 * mounted as server.js mounts it (verifyToken + auditMutations).
 *
 * Before the fix:
 *  - /operations/workflows (+ toggle) was open to any login and listed / switched
 *    off every company's approval workflows;
 *  - Department Workload counted every company's employees and showed a
 *    department with nobody in it as 100 % loaded;
 *  - "bottlenecks" were the age of project tasks; there were no settings.
 *
 * Covered here: who may read (any one of the summarised modules) and who may
 * configure (admin / super admin), company isolation of every list, the
 * per-company settings and their limits, the bottleneck drill-down's own
 * module gate, the retired endpoints (410) and the global-workflow guard.
 *
 * Self-cleaning: sweep() removes both synthetic companies and everything under them.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import request from 'supertest';
import jwt from 'jsonwebtoken';

if (!process.env.DATABASE_URL) {
  const here = dirname(fileURLToPath(import.meta.url));
  let envText;
  try {
    envText = readFileSync(resolve(here, '../../.env'), 'utf8');
  } catch {
    throw new Error('Neither DATABASE_URL nor backend/.env is available — this suite needs a real database.');
  }
  const dbPassword = envText.match(/^DB_PASSWORD=(.*)$/m)?.[1]?.trim();
  if (!dbPassword) throw new Error('DB_PASSWORD not found in backend/.env — this suite needs a real database.');
  process.env.DB_PASSWORD = dbPassword;
}

const { default: pool }              = await import('../config/db.js');
const { verifyToken }                = await import('../middlewares/auth.middleware.js');
const { auditMutations }             = await import('../middlewares/auditMutations.js');
const { buildApp }                   = await import('./helpers/testApp.js');
const { FIXTURE_CODE_SQL }           = await import('../shared/employeeCode.js');
const { default: operationsRoutes }  = await import('../modules/operations/operations.routes.js');

const app = buildApp(['/api/operations', verifyToken, auditMutations('admin'), operationsRoutes]);

const TAG = `ZZOPS${Date.now().toString(36).toUpperCase()}`;
const CODES = [`${TAG}A`, `${TAG}B`];
const co = {}, u = {}, wfl = {};
const DEPT = `${TAG} Dept`;

const tokenFor = (k) => jwt.sign({ userId: u[k].id, company_id: u[k].company, employee_id: null },
  process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path, who) => {
  const r = request(app)[method](path);
  return who ? r.set('Authorization', `Bearer ${tokenFor(who)}`) : r;
};

async function sweep() {
  await pool.query(`DELETE FROM workflow_steps WHERE workflow_id IN (SELECT id FROM workflows WHERE code LIKE $1)`, [`${TAG.toLowerCase()}%`]);
  await pool.query(`DELETE FROM workflows WHERE code LIKE $1`, [`${TAG.toLowerCase()}%`]);
  const noCo = `(SELECT id FROM users WHERE company_id IS NULL AND email = '${TAG.toLowerCase()}.nocompany@test.invalid')`;
  await pool.query(`DELETE FROM user_roles WHERE user_id IN ${noCo}`, []);
  await pool.query(`DELETE FROM users WHERE id IN ${noCo}`, []);
  const { rows } = await pool.query(`SELECT id FROM companies WHERE code = ANY($1)`, [CODES]);
  for (const { id } of rows) {
    const n = Number(id);
    const users = `(SELECT id FROM users WHERE company_id = ${n})`;
    await pool.query(`DELETE FROM company_settings WHERE company_id = $1`, [n]);
    await pool.query(`DELETE FROM accounts WHERE company_id = $1`, [n]);
    await pool.query(`DELETE FROM parties WHERE company_id = $1`, [n]);
    await pool.query(`DELETE FROM audit_logs WHERE user_id IN ${users}`, []).catch(() => {});
    await pool.query(`DELETE FROM access_denials WHERE user_id IN ${users}`, []).catch(() => {});
    await pool.query(`DELETE FROM user_roles WHERE user_id IN ${users}`, []);
    await pool.query(`DELETE FROM user_scope WHERE user_id IN ${users}`, []).catch(() => {});
    await pool.query(`DELETE FROM users WHERE company_id = $1`, [n]);
    await pool.query(`DELETE FROM employees WHERE company_id = $1`, [n]);
    await pool.query(`DELETE FROM interview_questions WHERE company_id = $1`, [n]).catch(() => {});
    await pool.query(`DELETE FROM companies WHERE id = $1`, [n]);
  }
}

const makeCompany = async (code) =>
  (await pool.query(`INSERT INTO companies (name, code) VALUES ($1,$2) RETURNING id`, [`${code} Co`, code])).rows[0].id;

async function makeUser(key, company, roleCode, legacyRole = null) {
  const { rows } = await pool.query(
    `INSERT INTO users (name, email, password_hash, company_id, is_active, role)
     VALUES ($1,$2,'not-a-real-hash',$3,true,$4) RETURNING id`,
    [`${TAG} ${key}`, `${TAG.toLowerCase()}.${key}@test.invalid`, company, legacyRole]);
  const { rows: role } = await pool.query(`SELECT id FROM roles WHERE LOWER(code) = $1 LIMIT 1`, [roleCode]);
  if (!role.length) throw new Error(`role '${roleCode}' is missing from the matrix`);
  await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)`, [rows[0].id, role[0].id]);
  u[key] = { id: rows[0].id, company };
}

const makeEmployee = (name, company, department, status = 'Active') => pool.query(
  `INSERT INTO employees (office_id, first_name, last_name, company_id, status, department)
   VALUES (${FIXTURE_CODE_SQL}, $1, 'Tester', $2, $3, $4)`, [`${TAG}${name}`, company, status, department]);

async function makeWorkflow(key, company) {
  const { rows: [w] } = await pool.query(
    `INSERT INTO workflows (name, code, module, trigger_event, is_active, company_id, description)
     VALUES ($1,$2,'travel','on_submit',true,$3,'test') RETURNING id`,
    [`${TAG} ${key}`, `${TAG.toLowerCase()}_${key}`, company]);
  const { rows: [s] } = await pool.query(
    `INSERT INTO workflow_steps (workflow_id, step_name, step_code, sequence_order, assignee_role, is_initial, is_terminal, sla_hours)
     VALUES ($1,'Manager','mgr',1,'manager',true,false,24) RETURNING id`, [w.id]);
  wfl[key] = { id: w.id, step: s.id };
}

beforeAll(async () => {
  await sweep();
  co.A = await makeCompany(CODES[0]);
  co.B = await makeCompany(CODES[1]);
  await makeUser('adminA', co.A, 'admin', 'admin');
  await makeUser('svcA',   co.A, 'service_manager');   // servicedesk only — no procurement
  await makeUser('empA',   co.A, 'employee');          // none of the summarised modules
  await makeUser('adminB', co.B, 'admin', 'admin');
  await makeUser('nocompany', null, 'service_manager');

  await makeEmployee('a1', co.A, DEPT);
  await makeEmployee('a2', co.A, DEPT);
  await makeEmployee('a3', co.A, DEPT, 'Terminated');       // not counted
  await makeEmployee('b1', co.B, DEPT);                     // other company — not counted for A
  await makeEmployee('b2', co.B, `${TAG} Only B`);          // department A has nobody in
  for (const [k, c] of [['A', co.A], ['B', co.B]]) {
    const { rows: [p] } = await pool.query(
      `INSERT INTO parties (company_id, name, party_type, party_code) VALUES ($1, $2, 'customer', $3) RETURNING id`,
      [c, `${TAG} Customer ${k}`, `${TAG}P${k}`]);
    await pool.query(`INSERT INTO accounts (company_id, name, party_id) VALUES ($1, $2, $3)`, [c, `${TAG} Customer ${k}`, p.id]);
  }

  await makeWorkflow('A', co.A);
  await makeWorkflow('B', co.B);
  await makeWorkflow('G', null);   // shared by every company
}, 60000);

afterAll(async () => { await sweep(); await pool.end(); });

describe('Operations views — who may read', () => {
  it('refuses a login with none of the summarised modules, and a login with no company', async () => {
    expect((await call('get', '/api/operations/bottlenecks', 'empA')).status).toBe(403);
    expect((await call('get', '/api/operations/department-workload', 'empA')).status).toBe(403);
    expect((await call('get', '/api/operations/bottlenecks', 'nocompany')).status).toBe(403);
    expect((await call('get', '/api/operations/bottlenecks')).status).toBe(401);
  });

  it('admits any one module grant (servicedesk here) and returns the queue rows', async () => {
    const r = await call('get', '/api/operations/bottlenecks', 'svcA');
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    for (const q of r.body) {
      expect(q).toEqual(expect.objectContaining({ process: expect.any(String), open: expect.any(Number), late: expect.any(Number) }));
      expect(['critical', 'high', 'medium', 'low', 'ok']).toContain(q.severity);
    }
  });

  it('the drill-down needs the queue’s own module: tickets yes, purchase orders no', async () => {
    expect((await call('get', '/api/operations/bottlenecks/ticket_sla/items', 'svcA')).status).toBe(200);
    expect((await call('get', '/api/operations/bottlenecks/po_delivery/items', 'svcA')).status).toBe(403);
    expect((await call('get', '/api/operations/bottlenecks/po_delivery/items', 'adminA')).status).toBe(200);
    expect((await call('get', '/api/operations/bottlenecks/nonsense/items', 'adminA')).status).toBe(404);
  });
});

describe('Department Workload — this company only, no invented load', () => {
  it('counts active staff of the caller’s company only, and capacity = staff × tasks per person', async () => {
    const r = await call('get', '/api/operations/department-workload', 'adminA');
    expect(r.status).toBe(200);
    const row = r.body.find(d => d.department === DEPT);
    expect(row.employee_count).toBe(2);              // a1, a2 — not the terminated a3, not B's b1
    expect(row.capacity).toBe(10);                   // default 5 per person
    expect(row.utilization_pct).toBe(0);
    expect(r.body.find(d => d.department === `${TAG} Only B`)).toBeUndefined();
  });

  it('lists the people behind a department — never another company’s', async () => {
    const r = await call('get', `/api/operations/department-workload/${encodeURIComponent(DEPT)}/people`, 'adminA');
    expect(r.status).toBe(200);
    expect(r.body.map(p => p.name).sort()).toEqual([`${TAG}a1 Tester`, `${TAG}a2 Tester`]);
  });
});

describe('Operations settings — per company, admins only, within limits', () => {
  it('a non-admin can read but not change them', async () => {
    const r = await call('get', '/api/operations/settings', 'svcA');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ tasks_per_person: 5, grn_inspection_days: 2, pr_approval_days: 3 });
    expect((await call('put', '/api/operations/settings', 'svcA').send({ tasks_per_person: 8 })).status).toBe(403);
  });

  it('rejects out-of-range values and stores a valid change for this company only', async () => {
    expect((await call('put', '/api/operations/settings', 'adminA').send({ tasks_per_person: 0 })).status).toBe(400);
    expect((await call('put', '/api/operations/settings', 'adminA').send({ grn_inspection_days: 1.5 })).status).toBe(400);
    const ok = await call('put', '/api/operations/settings', 'adminA').send({ tasks_per_person: 8 });
    expect(ok.status).toBe(200);
    expect(ok.body.tasks_per_person).toBe(8);
    expect((await call('get', '/api/operations/settings', 'adminB')).body.tasks_per_person).toBe(5);
    const w = await call('get', '/api/operations/department-workload', 'adminA');
    expect(w.body.find(d => d.department === DEPT).capacity).toBe(16);
  });
});

describe('Pick lists — this company’s records only', () => {
  it('customers and engineers come from the caller’s company', async () => {
    const r = await call('get', '/api/operations/pick-lists?types=customers,engineers', 'adminA');
    expect(r.status).toBe(200);
    const names = r.body.customers.map(c => c.name);
    expect(names).toContain(`${TAG} Customer A`);
    expect(names).not.toContain(`${TAG} Customer B`);
    expect(r.body.engineers.map(e => e.name)).not.toContain(`${TAG}b1 Tester`);
  });
});

describe('Approval workflows — admins of the owning company only', () => {
  it('is closed to non-admins (it used to be open to every login)', async () => {
    expect((await call('get', '/api/operations/workflows', 'svcA')).status).toBe(403);
    expect((await call('put', `/api/operations/workflows/${wfl.A.id}/toggle`, 'svcA').send({ is_active: false })).status).toBe(403);
  });

  it('lists this company’s and the shared workflows, never another company’s', async () => {
    const r = await call('get', '/api/operations/workflows', 'adminA');
    expect(r.status).toBe(200);
    const ids = r.body.map(w => w.id);
    expect(ids).toContain(wfl.A.id);
    expect(ids).toContain(wfl.G.id);
    expect(ids).not.toContain(wfl.B.id);
  });

  it('cannot touch another company’s workflow, nor a shared one without super admin', async () => {
    expect((await call('put', `/api/operations/workflows/${wfl.B.id}/toggle`, 'adminA').send({ is_active: false })).status).toBe(404);
    expect((await call('put', `/api/operations/workflows/${wfl.G.id}/toggle`, 'adminA').send({ is_active: false })).status).toBe(403);
    const { rows: [g] } = await pool.query(`SELECT is_active FROM workflows WHERE id = $1`, [wfl.G.id]);
    expect(g.is_active).toBe(true);
  });

  it('edits its own workflow’s step: role must exist, SLA 1–720 hours', async () => {
    const step = `/api/operations/workflows/${wfl.A.id}/steps/${wfl.A.step}`;
    expect((await call('put', step, 'adminA').send({ assignee_role: 'no_such_role' })).status).toBe(400);
    expect((await call('put', step, 'adminA').send({ sla_hours: 0 })).status).toBe(400);
    const ok = await call('put', step, 'adminA').send({ step_name: 'Head approval', assignee_role: 'admin', sla_hours: 48 });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual(expect.objectContaining({ step_name: 'Head approval', assignee_role: 'admin', sla_hours: 48 }));
    expect((await call('put', `/api/operations/workflows/${wfl.A.id}/toggle`, 'adminA').send({ is_active: 'no' })).status).toBe(400);
  });

  it('creating a workflow is retired (a new one would run nowhere)', async () => {
    expect((await call('post', '/api/operations/workflows', 'adminA').send({ name: 'x' })).status).toBe(410);
  });
});

describe('Retired', () => {
  it('/project-tracker answers 410', async () => {
    const r = await call('get', '/api/operations/project-tracker', 'adminA');
    expect(r.status).toBe(410);
    expect(r.body.code).toBe('PROJECT_TRACKER_RETIRED');
  });
});
