/**
 * Marketing hours live in the company Timesheet (owner decision, 8 Dec 26).
 * REAL router, service and test database.
 *
 *   - My Timesheet offers the campaigns the employee owns or has a task on,
 *     with their tasks, next to projects; campaigns are not pre-filled
 *   - a week row is booked to one project OR one campaign (+ optional task of
 *     that campaign); other people's campaigns, another campaign's task and
 *     days outside the campaign's run are refused
 *   - the week is submitted and the CAMPAIGN OWNER may approve it (as a
 *     project manager may for projects); an unrelated employee may not
 *   - Marketing reads these hours (list, summary, campaign detail, task
 *     hours); rejected hours never count; the old Marketing write is gone
 *
 * Fixed past weeks in mid-2026 inside an isolated company. Self-cleaning.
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
const { default: timesheetsRouter } = await import('../modules/timesheets/routes/timesheets.routes.js');
const { default: marketingRoutes } = await import('../modules/marketing/routes/marketing.routes.js');
const { verifyToken } = await import('../middlewares/auth.middleware.js');
const { requireCompanyScope } = await import('../shared/scope.js');
const { buildApp } = await import('./helpers/testApp.js');
const svc = await import('../modules/timesheets/autoTimesheet.service.js');
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies } = await import('./helpers/isolatedCompany.js');

const PREFIX = 'ZZTSC';
const WEEK = '2026-06-01';          // Monday, in the past
const fx = {};

function appAs({ userId, employeeId, roles = ['employee'] }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { userId, role: roles[0], roles, employee_id: employeeId, company_id: fx.co.companyId };
    req.scope = { company_id: fx.co.companyId };
    next();
  });
  app.use('/api/timesheets', timesheetsRouter);
  return app;
}
const mkt = buildApp(['/api/marketing', verifyToken, requireCompanyScope, marketingRoutes]);
const asAdmin = (method, path) => request(mkt)[method](path).set('Authorization', `Bearer ${fx.co.token()}`);

let seq = 0;
async function employee(label, managerId = null) {
  seq += 1;
  const { rows: [e] } = await pool.query(
    `INSERT INTO employees (company_id, office_id, first_name, last_name, company_email, status, department, joining_date, reporting_manager_id)
     VALUES ($1, $2, 'Zz', $3, $4, 'Active', 'Sales', '2020-01-01', $5) RETURNING id`,
    [fx.co.companyId, `EMP977${String(Date.now() % 1000).padStart(3, '0')}${seq}`, label,
     `${fx.co.code.toLowerCase()}.${label}@test.invalid`, managerId]);
  return e.id;
}
async function campaign(name, ownerId, { start = '2026-05-01', end = '2026-07-31', status = 'active' } = {}) {
  const { rows: [c] } = await pool.query(
    `INSERT INTO marketing_campaigns (company_id, name, type, status, start_date, end_date, owner_id)
     VALUES ($1, $2, 'email', $3, $4, $5, $6) RETURNING id`, [fx.co.companyId, name, status, start, end, ownerId]);
  return c.id;
}
async function task(title, campaignId, assignee) {
  const { rows: [t] } = await pool.query(
    `INSERT INTO marketing_tasks (company_id, campaign_id, title, assigned_to, status, priority)
     VALUES ($1, $2, $3, $4, 'pending', 'medium') RETURNING id`, [fx.co.companyId, campaignId, title, assignee]);
  return t.id;
}

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM timesheet_entries WHERE company_id = $1`);
  await q(`DELETE FROM marketing_tasks WHERE company_id = $1`);
  await q(`DELETE FROM marketing_campaigns WHERE company_id = $1`);
  await q(`DELETE FROM marketing_settings WHERE company_id = $1`);
  await q(`DELETE FROM employees WHERE company_id = $1`);
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  fx.co = await createIsolatedCompany(pool, PREFIX);
  fx.boss = await employee('boss');
  fx.owner = await employee('owner');
  fx.worker = await employee('worker', fx.boss);
  fx.stranger = await employee('stranger');
  fx.c1 = await campaign('ZZTSC Launch', fx.owner);                       // worker has a task here
  fx.c2 = await campaign('ZZTSC Other', fx.owner);                        // worker has nothing here
  fx.c3 = await campaign('ZZTSC Midweek', fx.worker, { start: '2026-06-03' }); // worker owns it, starts Wed
  fx.t1 = await task('ZZTSC write copy', fx.c1, fx.worker);
  fx.t2 = await task('ZZTSC other task', fx.c2, fx.owner);
  fx.asWorker = appAs({ userId: 990000201, employeeId: fx.worker });
  fx.asOwner = appAs({ userId: 990000202, employeeId: fx.owner });
  fx.asStranger = appAs({ userId: 990000203, employeeId: fx.stranger });
}, 60000);

afterAll(async () => {
  if (fx.co) { await sweep(fx.co.companyId); await dropIsolatedCompany(pool, fx.co.companyId); }
});

const put = (app, rows, submit = false) =>
  request(app).put('/api/timesheets/timesheets/my-week').send({ week_start: WEEK, rows, submit });

describe('My Timesheet offers campaigns', () => {
  it('lists the campaigns the employee owns or has a task on, with their tasks, and pre-fills none', async () => {
    const r = await request(fx.asWorker).get(`/api/timesheets/timesheets/my-week?week_start=${WEEK}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ids = r.body.campaigns.map(c => c.id);
    expect(ids).toContain(fx.c1);
    expect(ids).toContain(fx.c3);
    expect(ids).not.toContain(fx.c2);
    const c1 = r.body.campaigns.find(c => c.id === fx.c1);
    expect(c1.tasks.map(t => t.id)).toEqual([fx.t1]);
    for (const d of r.body.days) expect(Object.keys(d.split)).toEqual([]);   // no project → nothing pre-filled
  });

  it('counts a running campaign for the menu', async () => {
    const yes = await svc.onACampaign(fx.worker, fx.co.companyId, '2026-06-02');
    const no = await svc.onACampaign(fx.stranger, fx.co.companyId, '2026-06-02');
    expect(yes).toBe(true);
    expect(no).toBe(false);
  });
});

describe('booking campaign hours', () => {
  it('refuses another person\'s campaign, another campaign\'s task, days outside the run, and two targets', async () => {
    const notMine = await put(fx.asWorker, [{ work_date: '2026-06-01', campaign_id: fx.c2, hours: 2 }]);
    expect(notMine.status).toBe(403);
    expect(notMine.body.code).toBe('NOT_ON_CAMPAIGN');
    const wrongTask = await put(fx.asWorker, [{ work_date: '2026-06-01', campaign_id: fx.c1, marketing_task_id: fx.t2, hours: 2 }]);
    expect(wrongTask.body.code).toBe('BAD_TASK');
    const early = await put(fx.asWorker, [{ work_date: '2026-06-01', campaign_id: fx.c3, hours: 2 }]);
    expect(early.body.code).toBe('OUTSIDE_CAMPAIGN');
    const both = await put(fx.asWorker, [{ work_date: '2026-06-01', campaign_id: fx.c1, project_id: 1, hours: 2 }]);
    expect(both.body.code).toBe('BAD_TARGET');
  });

  it('saves campaign hours (with a task) as non-billable entries and submits the week', async () => {
    const rows = [
      { work_date: '2026-06-01', campaign_id: fx.c1, marketing_task_id: fx.t1, hours: 3 },
      { work_date: '2026-06-02', campaign_id: fx.c1, hours: 2.5 },
      { work_date: '2026-06-03', campaign_id: fx.c3, hours: 4 },
    ];
    const saved = await put(fx.asWorker, rows, true);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.status).toBe('submitted');
    const { rows: got } = await pool.query(
      `SELECT campaign_id, marketing_task_id, hours_worked::float h, is_billable, status, project_id
         FROM timesheet_entries WHERE employee_id = $1 AND deleted_at IS NULL ORDER BY work_date`, [fx.worker]);
    expect(got).toHaveLength(3);
    expect(got[0]).toMatchObject({ campaign_id: fx.c1, marketing_task_id: fx.t1, h: 3, is_billable: false, status: 'submitted', project_id: null });
    expect(got[1].marketing_task_id).toBeNull();
  });
});

describe('approval by the campaign owner', () => {
  it('shows the owner the submitted campaign hours and lets them approve; a stranger and the worker cannot', async () => {
    const list = await request(fx.asOwner).get('/api/timesheets/timesheets/approvals');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const mine = list.body.filter(r => r.employee_id === fx.worker);
    // The owner owns c1 only; the c3 entry is the worker's own campaign → the reporting manager's.
    expect(mine.map(r => r.campaign_id)).toEqual([fx.c1, fx.c1]);
    expect(mine[0].campaign_name).toBe('ZZTSC Launch');

    const ids = mine.map(r => r.id);
    const stranger = await request(fx.asStranger).post('/api/timesheets/timesheets/approve').send({ ids });
    expect(stranger.status).toBe(403);
    const self = await request(fx.asWorker).post('/api/timesheets/timesheets/approve').send({ ids });
    expect(self.status).toBe(403);
    const ok = await request(fx.asOwner).post('/api/timesheets/timesheets/approve').send({ ids });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.approved).toBe(2);
  });

  it('lets the reporting manager send back the rest, and rejected hours stop counting', async () => {
    const asBoss = appAs({ userId: 990000204, employeeId: fx.boss });
    const { rows: [e] } = await pool.query(
      `SELECT id FROM timesheet_entries WHERE employee_id = $1 AND campaign_id = $2 AND deleted_at IS NULL`, [fx.worker, fx.c3]);
    const r = await request(asBoss).post('/api/timesheets/timesheets/reject').send({ ids: [e.id], reason: 'Wrong campaign' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
});

describe('Marketing reads the company Timesheet', () => {
  it('lists, totals and attributes the hours; rejected hours are not counted', async () => {
    const list = await asAdmin('get', '/api/marketing/timesheets?month=6&year=2026');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body).toHaveLength(3);
    expect(list.body.map(r => r.status).sort()).toEqual(['approved', 'approved', 'rejected']);

    const sum = await asAdmin('get', '/api/marketing/timesheets/summary?month=6&year=2026');
    const w = sum.body.find(r => r.id === fx.worker);
    expect(w).toMatchObject({ total_hours: 5.5, approved_hours: 5.5 });

    const detail = await asAdmin('get', `/api/marketing/campaigns/${fx.c1}/analytics`);
    expect(detail.status).toBe(200);
    expect(detail.body.work.hours.find(h => h.id === fx.worker)).toMatchObject({ hours: 5.5, approved_hours: 5.5 });
    expect(Number(detail.body.work.tasks.find(t => t.id === fx.t1).hours_logged)).toBe(3);

    const c3 = await asAdmin('get', `/api/marketing/campaigns/${fx.c3}/analytics`);
    expect(c3.body.work.hours).toEqual([]);
  });

  it('no longer takes hours in Marketing', async () => {
    for (const [m, p] of [['post', '/api/marketing/timesheets'], ['patch', '/api/marketing/timesheets/1'], ['delete', '/api/marketing/timesheets/1']]) {
      const r = await asAdmin(m, p).send({});
      expect(r.status).toBe(410);
      expect(r.body.code).toBe('MOVED_TO_MY_TIMESHEET');
    }
  });

  it('accepts a campaign entry through the single-entry API and checks its task', async () => {
    const asOwnerAdmin = appAs({ userId: 990000205, employeeId: fx.owner, roles: ['admin'] });
    const bad = await request(asOwnerAdmin).post('/api/timesheets/timesheets')
      .send({ campaign_id: fx.c1, marketing_task_id: fx.t2, work_date: '2026-06-04', hours_worked: 1 });
    expect(bad.status).toBe(400);
    const both = await request(asOwnerAdmin).post('/api/timesheets/timesheets')
      .send({ campaign_id: fx.c1, project_id: 1, work_date: '2026-06-04', hours_worked: 1 });
    expect(both.status).toBe(400);
    const ok = await request(asOwnerAdmin).post('/api/timesheets/timesheets')
      .send({ campaign_id: fx.c2, marketing_task_id: fx.t2, work_date: '2026-06-04', hours_worked: 1, is_billable: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ campaign_id: fx.c2, is_billable: false, status: 'draft' });
    const reg = await request(asOwnerAdmin).get('/api/timesheets/timesheets/all?kind=campaign&start_date=2026-06-01&end_date=2026-06-07');
    expect(reg.status).toBe(200);
    expect(reg.body.find(r => r.id === ok.body.id)).toMatchObject({ campaign_name: 'ZZTSC Other', marketing_task_title: 'ZZTSC other task' });
  });
});
