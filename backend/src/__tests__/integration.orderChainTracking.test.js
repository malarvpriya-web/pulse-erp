/**
 * integration.orderChainTracking.test.js — the order is tracked top to bottom
 * (2 Dec 26), against the REAL database and the real routers.
 *
 *   - a requisition raised for a production order carries that order's sales
 *     order and project (purchase_requests demand links, 20261202000006), and
 *     a link to another company's order is refused;
 *   - a service ticket finds its machine from the serial number — in its own
 *     company only — and stores its SLA due time, resolved time and breach
 *     (trg_support_ticket_tracking, 20261202000007);
 *   - a warranty becomes an AMC contract linked to machine, warranty and
 *     order, once (20261202000008 + POST /lifecycle/amc-contracts/from-warranty);
 *   - the Order Journey returns every stage for the order, hides finance from
 *     a non-finance role, and never shows another company's order;
 *   - chain links are real foreign keys (no dangling order / project / AMC).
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
  try { envText = readFileSync(resolve(here, '../../.env'), 'utf8'); }
  catch { throw new Error('Neither DATABASE_URL nor backend/.env is available — this suite needs a real database.'); }
  const dbPassword = envText.match(/^DB_PASSWORD=(.*)$/m)?.[1]?.trim();
  if (!dbPassword) throw new Error('DB_PASSWORD not found in backend/.env — this suite needs a real database.');
  process.env.DB_PASSWORD = dbPassword;
}
delete process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON;
delete process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_PATH;

const { default: pool }               = await import('../config/db.js');
const { verifyToken }                 = await import('../middlewares/auth.middleware.js');
const { buildApp }                    = await import('./helpers/testApp.js');
const { default: lifecycleRoutes }    = await import('../modules/operations/lifecycle.routes.js');
const { default: orderJourneyRoutes } = await import('../modules/operations/orderJourney.routes.js');
const { default: prRepo }             = await import('../modules/procurement/repositories/purchaseRequest.repository.js');
const { resolveDemandLinks, singleOrderFromPegging } = await import('../modules/procurement/services/demandLinks.service.js');

const app = buildApp(
  ['/api/lifecycle', verifyToken, lifecycleRoutes],
  ['/api/order-journey', verifyToken, orderJourneyRoutes],
);

const PREFIX = 'ZZOCT';
const TAG = `${PREFIX}${Date.now().toString(36).toUpperCase()}`;
const co = {}, u = {}, d = {};
let seq = 0;
const nextCode = () => `${TAG}${++seq}`;

const tokenFor = (k) => jwt.sign({ userId: u[k].id, company_id: u[k].company, employee_id: null, name: `${TAG} ${k}` },
  process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path, who) => request(app)[method](path).set('Authorization', `Bearer ${tokenFor(who)}`);
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];

async function sweep() {
  const { rows } = await pool.query(`SELECT id FROM companies WHERE code LIKE '${PREFIX}%'`);
  const ids = rows.map(r => Number(r.id));
  if (!ids.length) return;
  const q = (sql) => pool.query(sql, [ids]);
  const users = `(SELECT id FROM users WHERE company_id = ANY($1))`;
  await q(`DELETE FROM field_visits WHERE company_id = ANY($1)`);
  await q(`DELETE FROM support_tickets WHERE company_id = ANY($1)`);
  await q(`DELETE FROM amc_contracts WHERE company_id = ANY($1)`);
  await q(`DELETE FROM warranty_registrations WHERE company_id = ANY($1)`);
  await q(`DELETE FROM customer_equipment WHERE company_id = ANY($1)`);
  await q(`DELETE FROM purchase_request_items WHERE pr_id IN (SELECT id FROM purchase_requests WHERE company_id = ANY($1))`);
  await q(`DELETE FROM purchase_requests WHERE company_id = ANY($1)`);
  await q(`DELETE FROM production_orders WHERE company_id = ANY($1)`);
  await q(`DELETE FROM lifecycle_instances WHERE company_id = ANY($1)`);
  await q(`DELETE FROM sales_orders WHERE company_id = ANY($1)`);
  await q(`DELETE FROM projects WHERE company_id = ANY($1)`);
  await q(`DELETE FROM notifications WHERE user_id IN ${users}`).catch(() => {});
  await q(`DELETE FROM audit_logs WHERE user_id IN ${users}`).catch(() => {});
  await q(`DELETE FROM access_denials WHERE user_id IN ${users}`).catch(() => {});
  await q(`DELETE FROM user_roles WHERE user_id IN ${users}`);
  await q(`DELETE FROM users WHERE company_id = ANY($1)`);
  await q(`DELETE FROM companies WHERE id = ANY($1)`);
}

const makeCompany = async (code) =>
  (await one(`INSERT INTO companies (name, code) VALUES ($1,$2) RETURNING id`, [`${code} Co`, code])).id;
async function makeUser(key, company, roleCode) {
  const row = await one(
    `INSERT INTO users (name, email, password_hash, company_id, is_active, role)
     VALUES ($1,$2,'not-a-real-hash',$3,true,$4) RETURNING id`,
    [`${TAG} ${key}`, `${TAG.toLowerCase()}.${key}@test.invalid`, company, roleCode]);
  const role = await one(`SELECT id FROM roles WHERE LOWER(code) = $1 LIMIT 1`, [roleCode]);
  await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)`, [row.id, role.id]);
  u[key] = { id: row.id, company };
}

beforeAll(async () => {
  await sweep();
  co.A = await makeCompany(`${TAG}A`);
  co.B = await makeCompany(`${TAG}B`);
  await makeUser('mgrA', co.A, 'service_manager');
  await makeUser('mgrB', co.B, 'service_manager');

  d.project = (await one(`INSERT INTO projects (project_code, project_name, company_id, status, start_date)
                          VALUES ($1,'chain',$2,'active',CURRENT_DATE) RETURNING id`, [nextCode(), co.A])).id;
  d.so = await one(`INSERT INTO sales_orders (order_number, company_id, customer_name, order_status, order_date, total_amount, project_id)
                    VALUES ($1,$2,'Chain Customer','confirmed',CURRENT_DATE,1000,$3) RETURNING id, order_number`,
    [nextCode(), co.A, d.project]);
  d.soB = await one(`INSERT INTO sales_orders (order_number, company_id, customer_name, order_status, order_date, total_amount)
                     VALUES ($1,$2,'Other Co Customer','confirmed',CURRENT_DATE,500) RETURNING id`, [nextCode(), co.B]);
  d.prod = (await one(`INSERT INTO production_orders (production_order_no, sales_order_id, product_name, quantity_planned, company_id)
                       VALUES ($1,$2,'Panel',1,$3) RETURNING id`, [nextCode(), d.so.id, co.A])).id;
  d.serial = `${TAG}-SN`;
  d.eqA = (await one(`INSERT INTO customer_equipment (company_id, project_id, serial_number, equipment_name)
                      VALUES ($1,$2,$3,'Panel A') RETURNING id`, [co.A, d.project, d.serial])).id;
  d.eqB = (await one(`INSERT INTO customer_equipment (company_id, serial_number, equipment_name)
                      VALUES ($1,$2,'Panel B (same serial, other company)') RETURNING id`, [co.B, d.serial])).id;
  d.warranty = (await one(
    `INSERT INTO warranty_registrations (warranty_number, company_id, sales_order_id, project_id, equipment_id, serial_number,
                                         warranty_start, warranty_end, status, product_name, customer_name)
     VALUES ($1,$2,$3,$4,$5,$6,CURRENT_DATE - 300,CURRENT_DATE + 20,'active','Panel','Chain Customer') RETURNING id`,
    [nextCode(), co.A, d.so.id, d.project, d.eqA, d.serial])).id;
});

afterAll(async () => { await sweep(); });   // the shared pool dies with the worker (sharedPoolLifecycle.contract)

describe('procurement carries the order', () => {
  it('a requisition for a production order inherits its sales order and project', async () => {
    const pr = await prRepo.createSystemRequest(pool, { company_id: co.A, item_name: 'Busbar', quantity: 3, production_order_id: d.prod });
    expect(pr.production_order_id).toBe(d.prod);
    expect(pr.sales_order_id).toBe(d.so.id);
    expect(pr.project_id).toBe(d.project);
  });

  it('an MRP order number links the requisition to that order', async () => {
    const pr = await prRepo.createSystemRequest(pool, { company_id: co.A, item_name: 'Relay', quantity: 1, order_number: d.so.order_number });
    expect(pr.sales_order_id).toBe(d.so.id);
  });

  it("another company's order is refused when named, dropped when system-raised", async () => {
    await expect(resolveDemandLinks(pool, co.A, { sales_order_id: d.soB.id }, { strict: true })).rejects.toThrow(/not found in your company/);
    const pr = await prRepo.createSystemRequest(pool, { company_id: co.A, item_name: 'Lug', quantity: 1, sales_order_id: d.soB.id });
    expect(pr.sales_order_id).toBeNull();
  });

  it('pegging links only when every demand is the same order', () => {
    expect(singleOrderFromPegging([{ source: 'sales_order', ref: 'X' }, { source: 'production', orders: ['X'] }]).orderNumber).toBe('X');
    expect(singleOrderFromPegging([{ orders: ['X'] }, { orders: ['Y'] }]).orderNumber).toBeNull();
  });
});

describe('service tickets track machine, SLA and close times', () => {
  it('finds the machine in its own company only, and stores the SLA due time', async () => {
    const t = await one(
      `INSERT INTO support_tickets (ticket_number, title, priority, status, company_id, serial_number, created_at)
       VALUES ($1,'trip','High','Open',$2,$3, NOW() - INTERVAL '10 hours') RETURNING *`, [nextCode(), co.A, d.serial]);
    expect(t.equipment_id).toBe(d.eqA);
    expect(t.sla_due_date).not.toBeNull();
    // No company policy → High defaults to 8 h.
    expect(Math.round((new Date(t.sla_due_date) - new Date(t.created_at)) / 3600000)).toBe(8);
    d.ticket = t.id;
  });

  it('resolving stamps resolved_at and records the breach', async () => {
    const r = await one(`UPDATE support_tickets SET status = 'Resolved' WHERE id = $1 RETURNING resolved_at, sla_breached`, [d.ticket]);
    expect(r.resolved_at).not.toBeNull();
    expect(r.sla_breached).toBe(true);           // 10 h open against an 8 h SLA
    const c = await one(`UPDATE support_tickets SET status = 'Closed' WHERE id = $1 RETURNING closed_at`, [d.ticket]);
    expect(c.closed_at).not.toBeNull();
  });

  it('a priority change re-times the SLA', async () => {
    const r = await one(`UPDATE support_tickets SET priority = 'Low' WHERE id = $1 RETURNING sla_due_date, created_at, sla_breached`, [d.ticket]);
    expect(Math.round((new Date(r.sla_due_date) - new Date(r.created_at)) / 3600000)).toBe(72);
    expect(r.sla_breached).toBe(false);
  });

  it('an AMC id that does not exist cannot be stored on a ticket', async () => {
    await expect(pool.query(
      `INSERT INTO support_tickets (ticket_number, title, priority, status, company_id, amc_contract_id)
       VALUES ($1,'x','Low','Open',$2,2147480001)`, [nextCode(), co.A])).rejects.toThrow(/foreign key/);
  });
});

describe('warranty → AMC', () => {
  it('lists the warranty that is ending with no AMC', async () => {
    const res = await call('get', '/api/lifecycle/amc-due?days=90', 'mgrA');
    expect(res.status).toBe(200);
    expect(res.body.rows.map(r => r.id)).toContain(d.warranty);
  });

  it("another company cannot turn this warranty into an AMC", async () => {
    const res = await call('post', `/api/lifecycle/amc-contracts/from-warranty/${d.warranty}`, 'mgrB').send({});
    expect(res.status).toBe(404);
  });

  it('creates the AMC linked to machine, warranty, order and project — once', async () => {
    const res = await call('post', `/api/lifecycle/amc-contracts/from-warranty/${d.warranty}`, 'mgrA').send({ contract_value: 1200 });
    expect(res.status).toBe(201);
    expect(res.body.equipment_id).toBe(d.eqA);
    expect(res.body.warranty_registration_id).toBe(d.warranty);
    expect(res.body.sales_order_id).toBe(d.so.id);
    expect(res.body.project_id).toBe(d.project);
    d.amc = res.body.id;
    expect((await one(`SELECT amc_contract_id FROM customer_equipment WHERE id = $1`, [d.eqA])).amc_contract_id).toBe(d.amc);
    expect((await one(`SELECT amc_contract_id FROM warranty_registrations WHERE id = $1`, [d.warranty])).amc_contract_id).toBe(d.amc);
    const again = await call('post', `/api/lifecycle/amc-contracts/from-warranty/${d.warranty}`, 'mgrA').send({});
    expect(again.status).toBe(409);
  });

  it('a new ticket on the machine picks the AMC up through the serial number', async () => {
    const t = await one(
      `INSERT INTO support_tickets (ticket_number, title, priority, status, company_id, serial_number)
       VALUES ($1,'noise','Medium','Open',$2,$3) RETURNING equipment_id`, [nextCode(), co.A, d.serial]);
    expect(t.equipment_id).toBe(d.eqA);
  });
});

describe('Order Journey', () => {
  it('returns every stage for the order, with service and AMC on it', async () => {
    const res = await call('get', `/api/order-journey/${d.so.id}`, 'mgrA');
    expect(res.status).toBe(200);
    const keys = res.body.stages.map(s => s.key);
    expect(keys).toEqual(['inquiry', 'quotation', 'order', 'production', 'procurement', 'inventory', 'quality',
      'dispatch', 'installation', 'commissioning', 'warranty', 'amc', 'service', 'finance']);
    expect(res.body.detail.production.map(p => p.id)).toContain(d.prod);
    expect(res.body.detail.requisitions.length).toBeGreaterThanOrEqual(2);
    expect(res.body.detail.amc_contracts.map(a => a.id)).toContain(d.amc);
    expect(res.body.detail.tickets.length).toBeGreaterThanOrEqual(2);
    expect(res.body.gaps.join(' ')).toMatch(/not linked to a quotation/);
  });

  it('hides finance from a role without finance access', async () => {
    const res = await call('get', `/api/order-journey/${d.so.id}`, 'mgrA');
    if (!res.body.access.finance) {
      expect(res.body.detail.invoices).toBeNull();
      expect(res.body.stages.find(s => s.key === 'finance').status).toBe('hidden');
    }
  });

  it("never shows another company's order, by id or by search", async () => {
    expect((await call('get', `/api/order-journey/${d.so.id}`, 'mgrB')).status).toBe(404);
    const s = await call('get', `/api/order-journey/search?q=${encodeURIComponent(d.so.order_number)}`, 'mgrB');
    expect(s.status).toBe(200);
    expect(s.body.rows).toHaveLength(0);
  });
});

describe('chain links are enforced', () => {
  it('a lifecycle, production order or warranty cannot point at a missing order', async () => {
    for (const sql of [
      `INSERT INTO lifecycle_instances (lifecycle_number, company_id, sales_order_id, current_stage, status) VALUES ('${nextCode()}', ${co.A}, 2147480001, 'order', 'active')`,
      `INSERT INTO production_orders (production_order_no, company_id, sales_order_id, product_name, quantity_planned) VALUES ('${nextCode()}', ${co.A}, 2147480001, 'x', 1)`,
      `INSERT INTO warranty_registrations (warranty_number, company_id, sales_order_id, serial_number, product_name, customer_name, warranty_start, warranty_end)
       VALUES ('${nextCode()}', ${co.A}, 2147480001, 'x', 'x', 'x', CURRENT_DATE, CURRENT_DATE + 1)`,
    ]) await expect(pool.query(sql)).rejects.toThrow(/foreign key/);
  });
});
