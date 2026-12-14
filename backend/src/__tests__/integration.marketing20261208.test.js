/**
 * Marketing fix-all + features (08 Dec 26).
 *
 *   · campaign type / status come from one list; an old value on a row is kept
 *     on edit; end before start is refused on create AND edit; a campaign whose
 *     end date has passed cannot be (re)opened;
 *   · the lifecycle job completes ended campaigns;
 *   · spend = approved supplier bills tagged to the campaign (ex-GST) + other
 *     spend; a pending bill does not count;
 *   · target-account / task priority is one lower-case list (critical included);
 *     CSV import matches by name, skips with reasons, never doubles a row;
 *   · campaign hours are read from the company Timesheet (Marketing no longer
 *     takes them); the summary counts leavers;
 *   · a sequence with an enquiry-status trigger enrols each enquiry once.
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

const { default: pool }            = await import('../config/db.js');
const { verifyToken }              = await import('../middlewares/auth.middleware.js');
const { requireCompanyScope }      = await import('../shared/scope.js');
const { buildApp }                 = await import('./helpers/testApp.js');
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser, paymentApprovalOff } = await import('./helpers/isolatedCompany.js');
const { default: marketingRoutes } = await import('../modules/marketing/routes/marketing.routes.js');
const { default: financeRoutes }   = await import('../modules/finance/routes/finance.routes.js');
const { runCampaignLifecycleCheck } = await import('../jobs/campaignLifecycle.cron.js');

const app = buildApp(
  ['/api/marketing', verifyToken, requireCompanyScope, marketingRoutes],
  ['/api/finance', verifyToken, requireCompanyScope, financeRoutes],
);

const PREFIX = 'ZZMKT';
let co, today;
const U = {};
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM sequence_enrollments WHERE sequence_id IN (SELECT id FROM email_sequences WHERE company_id = $1)`);
  await q(`DELETE FROM crm_email_sequence_steps WHERE sequence_id IN (SELECT id FROM email_sequences WHERE company_id = $1)`);
  await q(`DELETE FROM email_sequences WHERE company_id = $1`);
  await q(`DELETE FROM leads WHERE company_id = $1`);
  await q(`DELETE FROM timesheet_entries WHERE company_id = $1`);
  await q(`DELETE FROM marketing_tasks WHERE company_id = $1`);
  await q(`DELETE FROM marketing_pursuit_list WHERE company_id = $1`);
  await q(`UPDATE bills SET journal_entry_id = NULL, campaign_id = NULL WHERE company_id = $1`);
  await q(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE company_id = $1)`);
  await q(`DELETE FROM journal_entries WHERE company_id = $1`);
  await q(`DELETE FROM tds_transactions WHERE company_id = $1`);
  await q(`DELETE FROM bill_items WHERE bill_id IN (SELECT id FROM bills WHERE company_id = $1)`);
  await q(`DELETE FROM bills WHERE company_id = $1`);
  await q(`DELETE FROM parties WHERE company_id = $1`);
  await q(`DELETE FROM marketing_campaigns WHERE company_id = $1`);
  await q(`DELETE FROM marketing_settings WHERE company_id = $1`);
  await q(`DELETE FROM accounts WHERE company_id = $1`);
}

const campaign = async (body) => {
  const r = await call(U.admin, 'post', '/api/marketing/campaigns').send({ start_date: today, ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
};

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
  await paymentApprovalOff(pool, co.companyId);
  U.admin = co;
  U.maker = await addUser(pool, co, { label: 'maker', roleCode: 'finance_manager' });
  U.checker = await addUser(pool, co, { label: 'checker', roleCode: 'finance_manager' });
  ({ rows: [{ d: today }] } = await pool.query(`SELECT CURRENT_DATE::text AS d`));
}, 60000);

afterAll(async () => {
  if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); }
});

describe('Campaign rules', () => {
  it('takes types and statuses from one list, and keeps an old value on edit', async () => {
    const bad = await call(U.admin, 'post', '/api/marketing/campaigns').send({ name: 'ZZ old type', type: 'Standard', start_date: today });
    expect(bad.status).toBe(400);
    const c = await campaign({ name: 'ZZ webinar', type: 'webinar', status: 'draft' });
    await pool.query(`UPDATE marketing_campaigns SET type = 'Standard' WHERE id = $1`, [c.id]);
    const keep = await call(U.admin, 'put', `/api/marketing/campaigns/${c.id}`).send({ type: 'Standard', description: 'kept' });
    expect(keep.status, JSON.stringify(keep.body)).toBe(200);
    const swap = await call(U.admin, 'put', `/api/marketing/campaigns/${c.id}`).send({ type: 'Routine' });
    expect(swap.status).toBe(400);
    const st = await call(U.admin, 'patch', `/api/marketing/campaigns/${c.id}/status`).send({ status: 'bogus' });
    expect(st.status).toBe(400);
  });

  it('refuses end before start on create and on edit', async () => {
    const bad = await call(U.admin, 'post', '/api/marketing/campaigns').send({ name: 'ZZ dates', type: 'email', start_date: '2026-12-10', end_date: '2026-12-01' });
    expect(bad.status).toBe(400);
    const c = await campaign({ name: 'ZZ dates ok', type: 'email', start_date: today });
    const edit = await call(U.admin, 'put', `/api/marketing/campaigns/${c.id}`).send({ end_date: '2000-01-01' });
    expect(edit.status).toBe(400);
  });

  it('completes ended campaigns and will not reopen one without a later end date', async () => {
    const { rows: [c] } = await pool.query(
      `INSERT INTO marketing_campaigns (company_id, name, type, status, start_date, end_date)
       VALUES ($1, 'ZZ ended', 'email', 'active', CURRENT_DATE - 60, CURRENT_DATE - 30) RETURNING id`, [co.companyId]);
    await runCampaignLifecycleCheck();
    expect((await one(`SELECT status FROM marketing_campaigns WHERE id = $1`, [c.id])).status).toBe('completed');
    const reopen = await call(U.admin, 'patch', `/api/marketing/campaigns/${c.id}/status`).send({ status: 'active' });
    expect(reopen.status).toBe(400);
    const extend = await call(U.admin, 'put', `/api/marketing/campaigns/${c.id}`).send({ status: 'active', end_date: '2099-12-31' });
    expect(extend.status, JSON.stringify(extend.body)).toBe(200);
  });
});

describe('Spend from Finance', () => {
  it('counts an approved bill tagged to the campaign, not a pending one', async () => {
    const c = await campaign({ name: 'ZZ spend', type: 'paid', spent: 500 });
    const sup = (await one(`INSERT INTO parties (party_code, party_type, name, company_id, is_active)
                            VALUES ($1, 'Supplier', 'ZZMKT supplier', $2, true) RETURNING id`, [`ZZMKT-${Date.now().toString(36)}`, co.companyId])).id;
    const body = { supplier_id: sup, bill_date: today, due_date: today, gst_type: 'intra', campaign_id: c.id,
                   items: [{ description: 'Ads', quantity: 1, unit_price: 10000, gst_rate: 18 }] };
    const b = await call(U.maker, 'post', '/api/finance/bills').send(body);
    expect(b.status, JSON.stringify(b.body)).toBe(201);
    expect(Number((await one(`SELECT campaign_id FROM bills WHERE id = $1`, [b.body.id])).campaign_id)).toBe(c.id);

    let a = await call(U.admin, 'get', `/api/marketing/campaigns/${c.id}/analytics`);
    expect(Number(a.body.spent)).toBe(500);                 // pending bill: not spend yet
    expect(a.body.work.bills).toHaveLength(1);
    expect(a.body.work.bills[0].counted).toBe(false);

    const ap = await call(U.checker, 'post', `/api/finance/bills/${b.body.id}/approve`).send({});
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    a = await call(U.admin, 'get', `/api/marketing/campaigns/${c.id}/analytics`);
    expect(Number(a.body.billed_spent)).toBe(10000);        // before GST
    expect(Number(a.body.spent)).toBe(10500);
    const list = await call(U.admin, 'get', '/api/marketing/campaigns');
    expect(Number(list.body.find(x => x.id === c.id).total_spent)).toBe(10500);
  });

  it('refuses a campaign id from another company on a bill', async () => {
    const sup = (await one(`SELECT id FROM parties WHERE company_id = $1 LIMIT 1`, [co.companyId])).id;
    const r = await call(U.maker, 'post', '/api/finance/bills').send({ supplier_id: sup, bill_date: today, due_date: today, gst_type: 'intra',
      campaign_id: 999999999, items: [{ description: 'x', quantity: 1, unit_price: 1, gst_rate: 0 }] });
    expect(r.status).toBe(400);
  });
});

describe('Priority and import', () => {
  it('lower-cases priority, offers critical, refuses anything else', async () => {
    const ok = await call(U.admin, 'post', '/api/marketing/pursuit-list').send({ account_name: 'ZZ Acme', priority: 'Critical' });
    expect(ok.status).toBe(201);
    expect(ok.body.priority).toBe('critical');
    const bad = await call(U.admin, 'post', '/api/marketing/pursuit-list').send({ account_name: 'ZZ Acme 2', priority: 'urgent' });
    expect(bad.status).toBe(400);
    const t = await call(U.admin, 'post', '/api/marketing/tasks').send({ title: 'ZZ task', priority: 'HIGH' });
    expect(t.body.priority).toBe('high');
  });

  it('imports by name, skips with reasons, never doubles a row', async () => {
    // An account is a CRM face of a party (accounts.party_id is required).
    const party = (await one(`INSERT INTO parties (party_code, party_type, name, company_id, is_active)
                              VALUES ($1, 'Customer', 'ZZ Known Account', $2, true) RETURNING id`, [`ZZMKC-${Date.now().toString(36)}`, co.companyId])).id;
    // The party trigger (8 Dec 26) creates the account; make sure it is there.
    expect((await one(`SELECT COUNT(*)::int AS n FROM accounts WHERE party_id = $1 AND deleted_at IS NULL`, [party])).n).toBe(1);
    const c = await campaign({ name: 'ZZ import campaign', type: 'event' });
    const rows = [
      { account: 'zz known account', campaign: 'ZZ import campaign', priority: 'High' },
      { account: 'ZZ Brand New', campaign: '' },
      { account: 'ZZ Wrong', campaign: 'nope' },
      { account: '' },
    ];
    const r = await call(U.admin, 'post', '/api/marketing/pursuit-list/import').send({ rows });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.created).toBe(2);
    expect(r.body.skipped.map(s => s.line)).toEqual([4, 5]);
    expect(r.body.rows.find(x => x.account === 'zz known account').matched_account).toBe(true);
    const again = await call(U.admin, 'post', '/api/marketing/pursuit-list/import').send({ rows: rows.slice(0, 2) });
    expect(again.body.created).toBe(0);
    const tagged = await one(`SELECT COUNT(*)::int n FROM marketing_pursuit_list WHERE company_id = $1 AND campaign_id = $2`, [co.companyId, c.id]);
    expect(tagged.n).toBe(1);
  });
});

describe('Timesheets', () => {
  it('takes no hours in Marketing any more — they are booked in My Timesheet', async () => {
    const r = await call(U.admin, 'post', '/api/marketing/timesheets').send({ date: today, hours: 1 });
    expect(r.status).toBe(410);
  });

  it('counts people who have left in the month summary', async () => {
    const { rows: [e] } = await pool.query(
      `INSERT INTO employees (first_name, last_name, office_id, company_id, status) VALUES ('ZZ', 'Leaver', $2, $1, 'Terminated') RETURNING id`,
      [co.companyId, `EMP9${Date.now().toString().slice(-7)}`]);
    const c = await campaign({ name: 'ZZ leaver campaign', type: 'email' });
    await pool.query(
      `INSERT INTO timesheet_entries (company_id, employee_id, campaign_id, work_date, entry_date, hours_worked, status, is_billable)
       VALUES ($1, $2, $3, CURRENT_DATE, CURRENT_DATE, 3, 'approved', false)`, [co.companyId, e.id, c.id]);
    const d = new Date();
    const s = await call(U.admin, 'get', `/api/marketing/timesheets/summary?month=${d.getMonth() + 1}&year=${d.getFullYear()}`);
    expect(s.body.map(r => r.name)).toContain('ZZ Leaver');
    await pool.query(`DELETE FROM timesheet_entries WHERE employee_id = $1`, [e.id]);
    await pool.query(`DELETE FROM employees WHERE id = $1`, [e.id]);
  });
});

describe('Journeys enrol by enquiry status', () => {
  it('enrols an enquiry once when it reaches the trigger status', async () => {
    const { rows: [s] } = await pool.query(
      `INSERT INTO email_sequences (name, trigger_stage, is_active, company_id) VALUES ('ZZ seq', 'Qualified', true, $1) RETURNING id`, [co.companyId]);
    const { rows: [l] } = await pool.query(
      `INSERT INTO leads (company_name, email, status, company_id) VALUES ('ZZ Lead', 'zz@example.com', 'New', $1) RETURNING id`, [co.companyId]);
    const n = async () => (await one(`SELECT COUNT(*)::int n FROM sequence_enrollments WHERE sequence_id = $1 AND lead_id = $2`, [s.id, l.id])).n;
    expect(await n()).toBe(0);
    await pool.query(`UPDATE leads SET status = 'Qualified' WHERE id = $1`, [l.id]);
    expect(await n()).toBe(1);
    await pool.query(`UPDATE leads SET status = 'Contacted' WHERE id = $1`, [l.id]);
    await pool.query(`UPDATE leads SET status = 'Qualified' WHERE id = $1`, [l.id]);
    expect(await n()).toBe(1);
    const { rows: [nomail] } = await pool.query(
      `INSERT INTO leads (company_name, status, company_id) VALUES ('ZZ No Mail', 'Qualified', $1) RETURNING id`, [co.companyId]);
    expect((await one(`SELECT COUNT(*)::int n FROM sequence_enrollments WHERE lead_id = $1`, [nomail.id])).n).toBe(0);
  });
});

describe('One source per figure (8 Dec 26 dedupe)', () => {
  it('serves campaign totals from the Dashboard only; the list gets status counts', async () => {
    await campaign({ name: 'ZZ dedupe', type: 'email', status: 'active', budget: 5000 });
    const stats = await call(U.admin, 'get', '/api/marketing/campaigns/stats');
    expect(stats.status).toBe(200);
    expect(stats.body.active).toBeGreaterThanOrEqual(1);
    for (const k of ['total_budget', 'total_spent', 'billed_spent', 'total_leads']) expect(stats.body).not.toHaveProperty(k);
    const dash = await call(U.admin, 'get', '/api/marketing/dashboard?period=all');
    expect(dash.status).toBe(200);
    expect(dash.body).not.toHaveProperty('recent_campaigns');
    expect(Number(dash.body.stats.total_budget)).toBeGreaterThanOrEqual(5000);
    expect(dash.body.top_performing.length).toBeLessThanOrEqual(5);
  });

  it('no longer answers the two unused copies', async () => {
    expect((await call(U.admin, 'get', '/api/marketing/analytics/summary')).status).toBe(404);
    const c = await campaign({ name: 'ZZ no single read', type: 'email' });
    const one = await call(U.admin, 'get', `/api/marketing/campaigns/${c.id}`);
    expect(one.status).toBe(404);
  });
});

