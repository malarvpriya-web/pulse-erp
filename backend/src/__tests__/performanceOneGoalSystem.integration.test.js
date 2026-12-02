/**
 * One goal system (2026-11-25): Goals & KPIs holds every goal. KRA Management
 * is the template library — a goal made from a template remembers it and the
 * KRA analytics read those goals. Per-employee KRAs and OKR writes are retired
 * (410). A new goal is attached to a review cycle so the appraisal counts it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

if (!process.env.DATABASE_URL) {
  const here = dirname(fileURLToPath(import.meta.url));
  const pw = readFileSync(resolve(here, '../../.env'), 'utf8').match(/^DB_PASSWORD=(.*)$/m)?.[1]?.trim();
  if (pw) process.env.DB_PASSWORD = pw;
}

const { default: pool } = await import('../config/db.js');
const { default: performanceRouter } = await import('../modules/performance/routes/performance.routes.js');
const { default: kraRouter } = await import('../modules/performance/routes/kra.routes.js');
const { default: okrRouter } = await import('../modules/performance/routes/okr.routes.js');
const { createIsolatedCompany, dropIsolatedCompany } = await import('./helpers/isolatedCompany.js');

const fx = {};

function appAs({ userId, roles, employeeId, companyId = fx.co.companyId }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { userId, role: roles[0], roles, employee_id: employeeId, company_id: companyId };
    req.scope = { company_id: companyId };
    next();
  });
  app.use('/api/performance/kras', kraRouter);
  app.use('/api/performance/okr', okrRouter);
  app.use('/api/performance', performanceRouter);
  return app;
}

async function employee(co, label, managerId = null) {
  const { rows: [e] } = await pool.query(
    `INSERT INTO employees (company_id, office_id, first_name, last_name, company_email, status, department, joining_date, reporting_manager_id)
     VALUES ($1, $2, 'Zz', $3, $4, 'Active', 'QA', '2020-01-01', $5) RETURNING id`,
    [co.companyId, `EMP978${String(Date.now() % 1000).padStart(3, '0')}${label.length}`, label, `${co.code.toLowerCase()}.${label}@test.invalid`, managerId]);
  return e.id;
}

beforeAll(async () => {
  fx.co = await createIsolatedCompany(pool, 'ZZOGS');
  fx.other = await createIsolatedCompany(pool, 'ZZOGX');
  fx.lead = await employee(fx.co, 'lead');
  fx.me = await employee(fx.co, 'me', fx.lead);
  fx.asLead = appAs({ userId: 990000011, roles: ['employee'], employeeId: fx.lead });
  fx.asHR = appAs({ userId: 990000012, roles: ['hr'], employeeId: null });
  fx.cycle = (await pool.query(
    `INSERT INTO review_cycles (company_id, name, cycle_type, review_period, start_date, end_date, status)
     VALUES ($1, 'ZZOGS FY', 'annual', 'ZZOGS FY', '2026-04-01', '2027-03-31', 'active') RETURNING id`, [fx.co.companyId])).rows[0].id;
  fx.kra = (await pool.query(
    `INSERT INTO kra_definitions (company_id, name, description, weightage, department)
     VALUES ($1, 'ZZOGS On-time delivery', 'Ship on the promised date', 30, 'QA') RETURNING id`, [fx.co.companyId])).rows[0].id;
  fx.foreignKra = (await pool.query(
    `INSERT INTO kra_definitions (company_id, name, weightage) VALUES ($1, 'ZZOGX Foreign', 10) RETURNING id`, [fx.other.companyId])).rows[0].id;
});

afterAll(async () => {
  for (const co of [fx.co, fx.other]) {
    if (!co) continue;
    await pool.query(`DELETE FROM performance_goals WHERE company_id = $1`, [co.companyId]);
    await pool.query(`DELETE FROM kra_definitions WHERE company_id = $1`, [co.companyId]);
    await pool.query(`DELETE FROM review_cycles WHERE company_id = $1`, [co.companyId]);
    await pool.query(`DELETE FROM employees WHERE company_id = $1`, [co.companyId]);
    await dropIsolatedCompany(pool, co.companyId);
  }
});

describe('goals from KRA templates', () => {
  it('a team lead (employee role) can read the templates', async () => {
    const r = await request(fx.asLead).get('/api/performance/kras/definitions');
    expect(r.status).toBe(200);
    expect(r.body.map(k => k.id)).toEqual([fx.kra]);
  });

  it('a goal made from a template remembers it and joins the active cycle', async () => {
    const r = await request(fx.asLead).post('/api/performance/goals').send({
      employee_id: fx.me, goal_title: 'ZZOGS On-time delivery', target_value: 100, weightage: 30,
      kra_definition_id: String(fx.kra), due_date: '2026-12-31',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ kra_definition_id: fx.kra, goal_type: 'individual', cycle_id: fx.cycle });
  });

  it('a goal without a template is a plain goal, still in the cycle', async () => {
    const r = await request(fx.asLead).post('/api/performance/goals').send({
      employee_id: fx.me, goal_title: 'ZZOGS Own goal', target_value: 10, kra_definition_id: '',
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ kra_definition_id: null, cycle_id: fx.cycle });
  });

  it("another company's template is refused", async () => {
    const r = await request(fx.asLead).post('/api/performance/goals').send({
      employee_id: fx.me, goal_title: 'x', kra_definition_id: fx.foreignKra,
    });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('KRA_NOT_FOUND');
  });

  it('KRA analytics count the goals made from templates', async () => {
    await pool.query(`UPDATE performance_goals SET progress_pct = 60 WHERE kra_definition_id = $1`, [fx.kra]);
    const r = await request(fx.asHR).get('/api/performance/kras/analytics/summary');
    expect(r.status).toBe(200);
    expect(r.body).toEqual([expect.objectContaining({ department: 'QA', employees_with_kras: 1, total_kras: 1, avg_kra_score: '60.0' })]);
  });
});

describe('retired', () => {
  it.each([
    ['get', '/api/performance/kras/employee/1'],
    ['post', '/api/performance/kras/employee/1'],
    ['patch', '/api/performance/kras/1/self-score'],
    ['patch', '/api/performance/kras/1/manager-score'],
    ['delete', '/api/performance/kras/1'],
  ])('per-employee KRAs: %s %s answers 410', async (m, path) => {
    const r = await request(fx.asHR)[m](path).send({});
    expect(r.status).toBe(410);
    expect(r.body.code).toBe('KRA_IS_A_GOAL');
  });

  it('OKR writes answer 410; reads still answer', async () => {
    const w = await request(fx.asHR).post('/api/performance/okr/objectives').send({ title: 'x' });
    expect(w.status).toBe(410);
    expect(w.body.code).toBe('OKR_RETIRED');
    expect((await request(fx.asHR).get('/api/performance/okr/objectives')).status).toBe(200);
  });
});
