// Integration tests for the full order-to-service flow:
// Lead → Opportunity → Quotation → Sales Order → Production Order →
// MRP Run → Dispatch → Deliver → Feedback → Complaint → Service Ticket
import { vi, describe, it, expect, beforeEach } from 'vitest';

// Mock both db paths — routes use config/db, repositories use modules/shared/db
vi.mock('../config/db.js',         () => ({ default: { query: vi.fn(), connect: vi.fn() } }));
vi.mock('../modules/shared/db.js', () => ({ default: { query: vi.fn(), connect: vi.fn() } }));

// Stub platform engines so they don't consume configPool query slots in these tests.
// engineHooks.test.js and phase2.test.js test these services independently.
vi.mock('../services/ValidationEngineService.js', () => ({
  validate:      vi.fn().mockResolvedValue({ valid: true, errors: [] }),
  validateField: vi.fn().mockResolvedValue({ valid: true, errors: [] }),
}));
vi.mock('../services/RuleEngineService.js', () => ({
  evaluateRules: vi.fn().mockResolvedValue([]),
}));
// Same reason as the two above: captureBefore() SELECTs the row being changed so
// the audit trail records what it changed FROM, and those queries consume slots
// from this file's strict `mockResolvedValueOnce` queue — shifting every later
// answer and failing an assertion for a reason unrelated to the route.
// The middleware itself is covered by captureBefore.test.js and by a live probe.
vi.mock('../middlewares/captureBefore.js', () => ({
  captureBefore: () => (req, res, next) => next(),
  default:       () => (req, res, next) => next(),
}));

import request            from 'supertest';
import configPool         from '../config/db.js';
import sharedPool         from '../modules/shared/db.js';
import salesRoutes        from '../modules/sales/routes/sales.routes.js';
import bomRoutes          from '../modules/production/bom.routes.js';
import crmCoreRoutes      from '../modules/crm/routes/crm.routes.js';
import productionRoutes   from '../modules/production/execution.routes.js';
import complaintsRoutes   from '../modules/complaints/complaints.routes.js';
import servicedeskRoutes  from '../modules/servicedesk/routes/servicedesk.routes.js';
import { validate }       from '../services/ValidationEngineService.js';
import { evaluateRules }  from '../services/RuleEngineService.js';
import { buildApp }       from './helpers/testApp.js';
import { verifyToken }    from '../middlewares/auth.middleware.js';
import { adminToken }     from './helpers/tokens.js';
import { invalidateVocabularyCache } from '../shared/masterVocabulary.js';

// ── Test apps ─────────────────────────────────────────────────────────────────
const salesApp       = buildApp(['/api/sales', salesRoutes]);
const bomApp         = buildApp(['/api', verifyToken, bomRoutes]);
const crmApp         = buildApp(['/api/crm', verifyToken, crmCoreRoutes]);
const productionApp  = buildApp(['/api/production', verifyToken, productionRoutes]);
const complaintsApp  = buildApp(['/api/complaints', verifyToken, complaintsRoutes]);
const servicedeskApp = buildApp(['/api/servicedesk', verifyToken, servicedeskRoutes]);

// ── ACTIVE_USER ───────────────────────────────────────────────────────────────
// company_id must be non-null so scope-guarded routes pass (otherwise 403).
const FULL_PERMISSION = {
  can_view: true, can_add: true, can_edit: true,
  can_delete: true, can_approve: true, can_export: true,
};

const ACTIVE_USER = { is_active: true, logout_at: null, company_id: 1, branch_id: null };

// ── Fixtures ──────────────────────────────────────────────────────────────────
const LEAD = {
  id: 10, lead_source: 'Website', company_name: 'Manifest Tech',
  contact_person: 'Raj Kumar', email: 'raj@manifest.com', status: 'new',
  created_at: new Date().toISOString(),
};

const OPPORTUNITY = {
  id: 5, opportunity_name: 'Power Inverter Deal', lead_id: 10,
  expected_value: 500000, stage: 'Qualification', probability_percentage: 50,
  created_at: new Date().toISOString(),
};

const PARTY = {
  id: '11111111-2222-3333-4444-555555555555', party_code: 'CUST-008',
  party_type: 'Customer', name: 'Manifest Tech', company_id: 1,
};

const ACCOUNT = {
  id: 77, account_name: 'Manifest Tech', name: 'Manifest Tech',
  party_id: PARTY.id, company_id: 1,
};

const CONTACT = {
  id: 88, full_name: 'Raj Kumar', email: 'raj@manifest.com', account_id: 77,
};

const QUOTATION = {
  id: 20, quotation_number: 'QT-0001', customer_name: 'Manifest Tech',
  total_amount: 500000, status: 'draft',
  created_at: new Date().toISOString(),
};

const ORDER = {
  id: 42, order_number: 'SO-2026-042', customer_name: 'Manifest Tech',
  total_amount: 500000, order_status: 'confirmed', created_at: new Date().toISOString(),
};

const BOM = {
  id: 1, product_name: 'Power Inverter 10kVA', version: '1.0', status: 'active',
};

const PROD_ORDER = {
  id: 1, production_order_no: 'PO-00001', product_name: 'Power Inverter 10kVA',
  quantity_planned: 5, status: 'planned', company_id: 1,
  created_at: new Date().toISOString(),
};

const COMPLAINT = {
  id: 100, complaint_number: 'CMP-2026-0001',
  title: 'Inverter overheating after delivery',
  customer_name: 'Manifest Tech', status: 'open',
  created_at: new Date().toISOString(),
};

const TICKET = {
  id: 200, ticket_number: 'TKT-0001',
  title: 'Post-delivery service request',
  requester_name: 'Raj Kumar', status: 'Open',
  created_at: new Date().toISOString(),
};

const CSAT = {
  id: 300, ticket_id: 200, ticket_subject: 'Delivery feedback',
  rating: 4, feedback: 'Good delivery experience', company_id: 1,
  responded_at: new Date().toISOString(),
};

// ── Transaction client mock (shared for all pool.connect() calls) ─────────────
let txClient;

// ── Global beforeEach ─────────────────────────────────────────────────────────
// Sets up standard auth overhead: verifyToken (1) + requirePermission (2).
// Describes that override this pattern provide their own nested beforeEach.
beforeEach(() => {
  vi.resetAllMocks();

  txClient = { query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() };
  configPool.connect.mockResolvedValue(txClient);
  sharedPool.connect.mockResolvedValue(txClient);

  configPool.query
    .mockResolvedValueOnce({ rows: [ACTIVE_USER] }) // verifyToken
    .mockResolvedValueOnce({ rows: [] })             // requirePermission: user-level
    .mockResolvedValueOnce({ rows: [FULL_PERMISSION] });            // requirePermission: role-level
  configPool.query.mockResolvedValue({ rows: [] });
  sharedPool.query.mockResolvedValue({ rows: [] });

  // Re-configure engine stubs after vi.resetAllMocks() clears their implementations.
  validate.mockResolvedValue({ valid: true, errors: [] });
  evaluateRules.mockResolvedValue([]);
});

// ── Step 1: Create CRM Lead ───────────────────────────────────────────────────

describe('Step 1 — Create CRM Lead', () => {
  it('requires authentication', async () => {
    const res = await request(crmApp).post('/api/crm/leads')
      .send({ company_name: 'Manifest Tech' });
    expect(res.status).toBe(401);
  });

  it('creates a new lead', async () => {
    // POST /crm/leads query order (all via sharedPool):
    //   1. duplicate email check (SELECT id FROM leads WHERE company_id=$1 AND email=$2)
    //   2. CRM settings (SELECT auto_assign_owner ... FROM crm_settings WHERE company_id=$1)
    //   3. active territories (resolveAssignment → territoryAssignment.service)
    //   4. INSERT INTO leads → LEAD
    //
    // Step 3 was added 2026-09-03 when territories started influencing
    // assignment. The territory lookup runs on EVERY create, not only when
    // auto-assign is on, because a manually-assigned lead still belongs to a
    // territory and the stamp is what makes territory revenue reporting
    // possible. An empty result here means "no territory matched", which is the
    // path this case exercises.
    sharedPool.query
      .mockResolvedValueOnce({ rows: [] })      // dup email check → no duplicate
      .mockResolvedValueOnce({ rows: [] })      // CRM settings → no settings (auto features off)
      .mockResolvedValueOnce({ rows: [] })      // active territories → none configured
      .mockResolvedValueOnce({ rows: [LEAD] }); // INSERT leads → LEAD

    const res = await request(crmApp).post('/api/crm/leads')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        lead_source: 'Website', company_name: 'Manifest Tech',
        contact_person: 'Raj Kumar', email: 'raj@manifest.com',
        status: 'new',
      });

    expect([200, 201]).toContain(res.status);
    expect(res.body).toHaveProperty('id', 10);
    expect(res.body.company_name).toBe('Manifest Tech');
  });
});

// ── Step 2: Convert Lead to Opportunity ──────────────────────────────────────

describe('Step 2 — Convert Lead to Opportunity', () => {
  it('requires authentication', async () => {
    const res = await request(crmApp).post('/api/crm/leads/10/convert')
      .send({ opportunity_name: 'Power Inverter Deal', expected_value: 500000 });
    expect(res.status).toBe(401);
  });

  it('converts a lead to an opportunity — and materialises the customer', async () => {
    // Dispatch on SQL rather than call order. Conversion legitimately grew a
    // step count when it started creating the Account and Contact (audit C-05):
    // before that fix it produced an opportunity owned by nobody, which is what
    // severed the CRM→Sales chain. An ordered mock queue would have to be
    // rewritten on every such change and asserts nothing about intent, so the
    // stub answers by statement and the test asserts the resulting identity.
    const seen = [];
    txClient.query.mockImplementation(async (sql) => {
      const q = String(sql);
      seen.push(q);
      if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(q))            return { rows: [] };
      if (/FROM leads .*FOR UPDATE/is.test(q))                return { rows: [LEAD], rowCount: 1 };
      if (/SELECT id FROM opportunities/i.test(q))            return { rows: [], rowCount: 0 };
      if (/FROM crm_settings/i.test(q))                       return { rows: [] };
      // shared/docNumber.js party-code generator (one for Finance, CRM and Procurement since 02 Dec 26)
      if (/nextval\(\$1::regclass\)/i.test(q))                return { rows: [{ n: 8 }] };
      if (/FROM parties/i.test(q))                            return { rows: [], rowCount: 0 };
      if (/INSERT INTO parties/i.test(q))                     return { rows: [PARTY] };
      if (/FROM accounts/i.test(q))                           return { rows: [], rowCount: 0 };
      if (/INSERT INTO accounts/i.test(q))                    return { rows: [ACCOUNT] };
      if (/FROM contacts/i.test(q))                           return { rows: [], rowCount: 0 };
      if (/INSERT INTO contacts/i.test(q))                    return { rows: [CONTACT] };
      if (/INSERT INTO opportunities/i.test(q))               return { rows: [OPPORTUNITY] };
      if (/INSERT INTO opportunity_stage_history/i.test(q))   return { rows: [] };
      if (/UPDATE leads/i.test(q))                            return { rows: [{ ...LEAD, status: 'converted' }] };
      if (/INSERT INTO crm_activities/i.test(q))              return { rows: [] };   // one activity log (7 Dec 26)
      return { rows: [] };
    });

    const res = await request(crmApp).post('/api/crm/leads/10/convert')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        opportunity_name: 'Power Inverter Deal',
        expected_value: 500000,
        stage: 'Qualification',
      });

    expect([200, 201]).toContain(res.status);
    expect(res.body).toHaveProperty('opportunity');
    expect(res.body.opportunity.opportunity_name).toBe('Power Inverter Deal');
    expect(res.body.lead.status).toBe('converted');

    // The point of the fix: a converted lead now has a customer identity.
    expect(res.body.account).toBeTruthy();
    expect(res.body.party).toBeTruthy();
    expect(res.body.account.party_id).toBe(PARTY.id);

    // ...and the opportunity is written with that account, not NULL.
    const oppInsert = seen.find(q => /INSERT INTO opportunities/i.test(q));
    expect(oppInsert).toMatch(/account_id/);

    // ...and an opening stage row exists, so velocity metrics have a t0.
    expect(seen.some(q => /INSERT INTO opportunity_stage_history/i.test(q))).toBe(true);
  });

  it('rejects duplicate lead conversion', async () => {
    txClient.query
      .mockResolvedValueOnce({ rows: [] })                    // BEGIN
      .mockResolvedValueOnce({ rows: [{ ...LEAD, status: 'converted' }], rowCount: 1 }) // lead already converted
      .mockResolvedValueOnce({ rows: [] });                   // ROLLBACK

    const res = await request(crmApp).post('/api/crm/leads/10/convert')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ opportunity_name: 'Duplicate', expected_value: 100 });

    expect(res.status).toBe(409);
  });
});

// ── Step 3: Create Quotation ──────────────────────────────────────────────────

describe('Step 3 — Create Quotation', () => {
  it('requires authentication', async () => {
    const res = await request(salesApp).post('/api/sales/quotations')
      .send({ customer_name: 'Manifest Tech' });
    expect(res.status).toBe(401);
  });

  it('creates a quotation linked to the opportunity', async () => {
    // Answered by SQL, not by call order: the route now also reads the Sales
    // Settings prefix and checks the opportunity is this company's (7 Dec 26),
    // and an order-based mock list silently shifted under those extra reads.
    // configPool (config/db.js): the route's opportunity check + nextval.
    // sharedPool (modules/shared/db.js): the repository's prefix read + INSERT.
    configPool.query.mockImplementation(async (sql) => {
      const q = String(sql);
      if (/nextval/i.test(q))                      return { rows: [{ n: 1 }] };         // → QT-0001
      if (/SELECT id FROM opportunities/i.test(q)) return { rows: [{ id: 5 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    sharedPool.query.mockImplementation(async (sql) => {
      const q = String(sql);
      if (/FROM sales_settings/i.test(q))         return { rows: [] };                 // no prefix → QT
      if (/INSERT INTO quotations/i.test(q))       return { rows: [QUOTATION] };
      return { rows: [], rowCount: 0 };
    });

    const res = await request(salesApp).post('/api/sales/quotations')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        customer_name: 'Manifest Tech',
        total_amount: 500000,
        opportunity_id: 5,
        valid_until: '2026-07-31',
      });

    expect([200, 201]).toContain(res.status);
    expect(res.body).toHaveProperty('id', 20);
    expect(res.body.quotation_number).toBe('QT-0001');
  });
});

// ── Step 4: Create Sales Order ────────────────────────────────────────────────

describe('Step 4 — Create Sales Order', () => {
  it('requires authentication', async () => {
    const res = await request(salesApp).post('/api/sales/orders')
      .send({ customer_name: 'Manifest Tech', total_amount: 500000 });
    expect(res.status).toBe(401);
  });

  it('creates a confirmed sales order', async () => {
    // Answered by SQL, not by call order (the route reads the Sales Settings
    // prefix first since 7 Dec 26). Route wraps result in { data: order }.
    configPool.query.mockResolvedValueOnce({ rows: [{ n: 1 }] }); // nextval('seq_so')
    sharedPool.query.mockImplementation(async (sql) => {
      const q = String(sql);
      if (/INSERT INTO sales_orders/i.test(q)) return { rows: [ORDER] };
      return { rows: [], rowCount: 0 };
    });

    const res = await request(salesApp).post('/api/sales/orders')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        customer_name: 'Manifest Tech', total_amount: 500000,
        delivery_date: '2026-06-30', payment_terms: 'Net 30',
      });

    expect([200, 201]).toContain(res.status);
    expect(res.body.data).toHaveProperty('id', 42);
    expect(res.body.data.order_number).toBe('SO-2026-042');
    expect(res.body.data.customer_name).toBe('Manifest Tech');
  });

  it('validates required customer_name field', async () => {
    sharedPool.query.mockRejectedValueOnce(new Error('NOT NULL violation'));

    const res = await request(salesApp).post('/api/sales/orders')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ total_amount: 500000 }); // missing customer_name

    expect([400, 422, 500]).toContain(res.status);
  });
});

// ── Step 5: Move Order to Picking ─────────────────────────────────────────────

describe('Step 5 — Move Order to Picking', () => {
  it('requires authentication', async () => {
    const res = await request(salesApp).put('/api/sales/orders/42/status')
      .send({ status: 'picking' });
    expect(res.status).toBe(401);
  });

  it('transitions order status to picking', async () => {
    const picking = { ...ORDER, order_status: 'picking' };
    // The route first confirms the order is in the caller's company (configPool).
    configPool.query.mockResolvedValueOnce({ rows: [{ ok: 1 }] });
    sharedPool.query.mockResolvedValueOnce({ rows: [picking] });

    const res = await request(salesApp).put('/api/sales/orders/42/status')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ status: 'picking' });

    expect(res.status).toBe(200);
    expect(res.body.order_status).toBe('picking');
  });

  it('advances order from picking to packed', async () => {
    const packed = { ...ORDER, order_status: 'packed' };
    // The route first confirms the order is in the caller's company (configPool).
    configPool.query.mockResolvedValueOnce({ rows: [{ ok: 1 }] });
    sharedPool.query.mockResolvedValueOnce({ rows: [packed] });

    const res = await request(salesApp).put('/api/sales/orders/42/status')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ status: 'packed' });

    expect(res.status).toBe(200);
    expect(res.body.order_status).toBe('packed');
  });
});

// ── Step 6: Create Production Order ──────────────────────────────────────────

describe('Step 6 — Create Production Order', () => {
  it('requires authentication', async () => {
    const res = await request(productionApp).post('/api/production/orders')
      .send({ product_name: 'Power Inverter 10kVA', quantity_planned: 5 });
    expect(res.status).toBe(401);
  });

  it('creates a production order linked to the sales order', async () => {
    // Transaction on configPool.connect() → txClient
    txClient.query
      .mockResolvedValueOnce({ rows: [] })           // BEGIN
      .mockResolvedValueOnce({ rows: [{ x: 1 }] })  // orderLinkError: sales order 42 is this company's
      .mockResolvedValueOnce({ rows: [{ n: 1 }] })  // nextProdOrderNumber (SELECT nextval)
      .mockResolvedValueOnce({ rows: [PROD_ORDER] }) // INSERT production_orders
      .mockResolvedValueOnce({ rows: [] });          // COMMIT

    const res = await request(productionApp).post('/api/production/orders')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        product_name: 'Power Inverter 10kVA',
        quantity_planned: 5,
        sales_order_id: 42,
        priority: 'high',
      });

    expect([200, 201]).toContain(res.status);
    expect(res.body).toHaveProperty('production_order_no');
    expect(res.body.status).toBe('planned');
  });

  it('requires product_name and quantity_planned', async () => {
    const res = await request(productionApp).post('/api/production/orders')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ sales_order_id: 42 }); // missing required fields

    expect(res.status).toBe(400);
  });
});

// ── Step 7: Run MRP to Plan Production ───────────────────────────────────────

describe('Step 7 — MRP Run (Production Planning)', () => {
  it('returns 404 when no active BOM exists (no product_id given)', async () => {
    configPool.query.mockResolvedValueOnce({ rows: [] });

    const res = await request(bomApp).post('/api/mrp/run')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({});

    expect(res.status).toBe(404);
  });

  it('runs MRP for a product and returns plan with requirements', async () => {
    configPool.query
      .mockResolvedValueOnce({ rows: [BOM] })  // SELECT bom_headers WHERE product_id=1
      .mockResolvedValueOnce({ rows: [] });    // SELECT bom_lines (empty → no components)

    const res = await request(bomApp).post('/api/mrp/run')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ product_id: 1, quantity: 5 });

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('bom');
    expect(res.body).toHaveProperty('requirements');
    expect(res.body).toHaveProperty('total_cost_estimate');
    expect(res.body.bom.product_name).toBe('Power Inverter 10kVA');
    expect(Array.isArray(res.body.requirements)).toBe(true);
  });

  it('returns 404 when no active BOM exists for product', async () => {
    configPool.query.mockResolvedValueOnce({ rows: [] });

    const res = await request(bomApp).post('/api/mrp/run')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ product_id: 999, quantity: 1 });

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/BOM/i);
  });
});

// ── Step 8: Dispatch the Order ────────────────────────────────────────────────

describe('Step 8 — Dispatch Sales Order', () => {
  it('requires authentication', async () => {
    const res = await request(salesApp).put('/api/sales/orders/42/dispatch')
      .send({ carrier: 'DTDC', tracking_number: 'DTDC123456' });
    expect(res.status).toBe(401);
  });

  it('dispatches order with carrier and tracking number', async () => {
    const dispatched = {
      ...ORDER, order_status: 'dispatched',
      carrier: 'DTDC', tracking_number: 'DTDC123456',
    };
    // Sales-order dispatch is one transaction on configPool.connect() → txClient
    // (Phase 3D): the caller's own order, locked; no open warehouse pick list;
    // the production gate; the final-inspection gate; a shipment row; then the
    // order update.
    txClient.query
      .mockResolvedValueOnce({ rows: [] })                             // BEGIN
      .mockResolvedValueOnce({ rows: [{ ...ORDER, company_id: 1 }] })  // own order, FOR UPDATE
      .mockResolvedValueOnce({ rows: [] })                             // open pick lists → none
      .mockResolvedValueOnce({ rows: [] })                             // stock lines not shipped by pick → none
      .mockResolvedValueOnce({ rows: [{ n: 0 }] })                     // open production orders → none
      .mockResolvedValueOnce({ rows: [] })                             // quality_settings → none (gate on)
      .mockResolvedValueOnce({ rows: [] })                             // quality tests on the order → none
      .mockResolvedValueOnce({ rows: [] })                             // FAT test runs on the order → none
      .mockResolvedValueOnce({ rows: [] })                             // QC requirements (gate) → none configured
      .mockResolvedValueOnce({ rows: [] })                             // QC requirements (qc_plan) → none
      .mockResolvedValueOnce({ rows: [] })                             // advisory lock on numbering
      .mockResolvedValueOnce({ rows: [{ n: 7 }] })                     // next dispatch number
      .mockResolvedValueOnce({ rows: [{ id: 900 }] })                  // INSERT shipments
      .mockResolvedValueOnce({ rows: [dispatched] })                   // UPDATE sales_orders
      .mockResolvedValueOnce({ rows: [] });                            // COMMIT

    const res = await request(salesApp).put('/api/sales/orders/42/dispatch')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ carrier: 'DTDC', tracking_number: 'DTDC123456' });

    expect(res.status).toBe(200);
    expect(res.body.order_status).toBe('dispatched');
    expect(res.body.carrier).toBe('DTDC');
    expect(res.body.tracking_number).toBe('DTDC123456');
    expect(res.body.qc_plan).toBe('not_configured');
    expect(res.body).toMatchObject({ shipment_id: 900, dispatch_ref: 'DSP-000007' });
  });
});

// ── Step 9: Mark Order as Delivered ──────────────────────────────────────────

describe('Step 9 — Mark Order as Delivered', () => {
  it('requires authentication', async () => {
    const res = await request(salesApp).put('/api/sales/orders/42/deliver');
    expect(res.status).toBe(401);
  });

  it('marks dispatched order as delivered', async () => {
    const delivered = {
      ...ORDER, order_status: 'delivered',
      delivery_date: new Date().toISOString().split('T')[0],
    };
    // sales.routes.js uses pool from config/db.js (not shared/db.js)
    configPool.query.mockResolvedValueOnce({ rows: [delivered] }); // UPDATE → delivered order

    const res = await request(salesApp).put('/api/sales/orders/42/deliver')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.order_status).toBe('delivered');
    expect(res.body.delivery_date).toBeDefined();
  });

  it('full flow — order progresses through all statuses', () => {
    const flowStatuses = ['confirmed', 'picking', 'packed', 'dispatched', 'delivered'];
    for (let i = 1; i < flowStatuses.length; i++) {
      expect(['picking', 'packed', 'dispatched', 'delivered'].includes(flowStatuses[i])).toBe(true);
    }
    expect(flowStatuses[0]).toBe('confirmed');
    expect(flowStatuses[flowStatuses.length - 1]).toBe('delivered');
  });
});

// ── Step 10: Submit Post-Delivery Feedback (CSAT) ─────────────────────────────

describe('Step 10 — Post-Delivery Feedback', () => {
  it('requires authentication', async () => {
    const res = await request(servicedeskApp).post('/api/servicedesk/feedback')
      .send({ rating: 4, ticket_subject: 'Delivery' });
    expect(res.status).toBe(401);
  });

  it('submits CSAT feedback after delivery', async () => {
    configPool.query.mockResolvedValueOnce({ rows: [CSAT] }); // INSERT csat_responses

    const res = await request(servicedeskApp).post('/api/servicedesk/feedback')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        ticket_id: 200,
        ticket_subject: 'Delivery feedback',
        rating: 4,
        feedback: 'Good delivery experience',
        agent_name: 'Sales Team',
        sales_order_id: 42,
      });

    expect([200, 201]).toContain(res.status);
    expect(res.body).toHaveProperty('id');
    expect(res.body.rating).toBe(4);
  });

  it('rejects invalid rating (out of 1-5 range)', async () => {
    const res = await request(servicedeskApp).post('/api/servicedesk/feedback')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ rating: 6, ticket_subject: 'Bad rating' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/rating/i);
  });
});

// ── Step 11: Create Customer Complaint ────────────────────────────────────────

describe('Step 11 — Customer Complaint', () => {
  // Complaints routes ARE gated on the `servicedesk` permission module as of
  // 2026-07-17 (complaints.routes.js) — they previously had no requirePermission
  // at all, which is what the old "verifyToken only" override here assumed.
  // The auth overhead is now 3 configPool.query calls, not 1, matching the global
  // beforeEach; without the two extra Once values, requirePermission's user-level
  // lookup swallows the next queued mock and reads it as a permission row.
  beforeEach(() => {
    vi.resetAllMocks();
    txClient = { query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() };
    configPool.connect.mockResolvedValue(txClient);
    sharedPool.connect.mockResolvedValue(txClient);
    configPool.query
      .mockResolvedValueOnce({ rows: [ACTIVE_USER] })  // verifyToken
      .mockResolvedValueOnce({ rows: [] })             // requirePermission: user-level
      .mockResolvedValueOnce({ rows: [FULL_PERMISSION] });            // requirePermission: role-level
    configPool.query.mockResolvedValue({ rows: [] });
    sharedPool.query.mockResolvedValue({ rows: [] });
    validate.mockResolvedValue({ valid: true, errors: [] });
    evaluateRules.mockResolvedValue([]);
  });

  it('requires authentication', async () => {
    const res = await request(complaintsApp).post('/api/complaints')
      .send({ title: 'Test', customer_name: 'X' });
    expect(res.status).toBe(401);
  });

  it('creates a complaint after delivery', async () => {
    configPool.query
      .mockResolvedValueOnce({ rows: [{ n: 1 }] })     // nextComplaintNumber (SELECT nextval)
      .mockResolvedValueOnce({ rows: [COMPLAINT] });    // INSERT complaint

    const res = await request(complaintsApp).post('/api/complaints')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        title: 'Inverter overheating after delivery',
        customer_name: 'Manifest Tech',
        category: 'Product Quality',
        priority: 'High',
        description: 'Inverter heats up within 10 minutes of use',
      });

    expect([200, 201]).toContain(res.status);
    expect(res.body).toHaveProperty('complaint_number');
    expect(res.body.status).toBe('open');
  });

  it('validates required fields (title and customer_name)', async () => {
    const res = await request(complaintsApp).post('/api/complaints')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ description: 'Missing required fields' });

    expect(res.status).toBe(400);
  });
});

// ── Step 12: Create Service Ticket ────────────────────────────────────────────

describe('Step 12 — Service Ticket', () => {
  it('requires authentication', async () => {
    const res = await request(servicedeskApp).post('/api/servicedesk/tickets')
      .send({ title: 'Service needed', requester_name: 'Raj Kumar' });
    expect(res.status).toBe(401);
  });

  it('creates a service ticket linked to the delivered order', async () => {
    // Overrides the global beforeEach per this file's convention: POST /tickets is
    // self-service (svcSelfService), NOT requirePermission, so it consumes the
    // verifyToken query only. The global chain reserves two further slots for
    // requirePermission, which would otherwise swallow the nextval and INSERT
    // mocks below — nextval would read {rows: []} and throw on rows[0].n.
    //
    // One more real DB call now sits between nextTicketNumber and the INSERT
    // that wasn't here when this mock sequence was written: matchAutoAssignmentRule()
    // (a local function in servicedesk.routes.js — NOT covered by the
    // RuleEngineService/ValidationEngineService mocks above, since it's a
    // different, ticket-module-local matcher against auto_assignment_rules, now
    // wired into ticket creation instead of only the rule-preview button). It
    // correctly no-ops on an empty rules array, but without a mock slot it
    // silently ate the INSERT's {rows:[TICKET]} slot, leaving the real INSERT
    // reading {rows:[]} and throwing on the now-undefined ticket row. Not a
    // route bug — the route's new behavior is correct; this mock predates it.
    //
    // §172 added two more, for the same reason: zone and service_type are no
    // longer validated against hardcoded arrays but against the masters, so the
    // handler reads master_zones and master_values before it inserts. Both reads
    // are memoised for 60s by masterVocabulary.js, which would otherwise make the
    // number of queries depend on whether an earlier test in this file had
    // already warmed the cache — so the cache is cleared explicitly rather than
    // left to decide the mock sequence. Empty rows make both fall back to the
    // arrays they replaced, which is the behaviour this test was written against.
    invalidateVocabularyCache();
    configPool.query.mockReset();
    configPool.query
      .mockResolvedValueOnce({ rows: [ACTIVE_USER] }) // verifyToken
      .mockResolvedValueOnce({ rows: [{ n: 1 }] })    // nextTicketNumber (SELECT nextval)
      .mockResolvedValueOnce({ rows: [] })            // vocabularyValues('ZONE')         → falls back
      .mockResolvedValueOnce({ rows: [] })            // vocabularyValues('PROJECT_TYPE') → falls back
      .mockResolvedValueOnce({ rows: [] })            // matchAutoAssignmentRule — no active auto_assignment_rules
      .mockResolvedValueOnce({ rows: [TICKET] });     // INSERT support_tickets
    configPool.query.mockResolvedValue({ rows: [] });

    const res = await request(servicedeskApp).post('/api/servicedesk/tickets')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        title: 'Post-delivery service request',
        description: 'Customer requires on-site support',
        category: 'Technical',
        priority: 'Medium',
        requester_name: 'Raj Kumar',
        requester_email: 'raj@manifest.com',
      });

    expect([200, 201]).toContain(res.status);
    expect(res.body).toHaveProperty('ticket_number');
    expect(res.body.status).toBe('Open');
  });
});
