/**
 * Smoke tests — Inventory module
 *
 * Covers high-value inventory flows:
 *   1. Auth gate — 401 without token on all write endpoints
 *   2. GET /items — list requires inventory.view permission
 *   3. POST /items — create item; 422 on validation failure
 *   4. POST /stock/movement — stock-in / stock-out transaction
 *   5. GET /stock/summary — returns stock levels
 *   6. GET /stock/low-stock — low-stock alert list
 *   7. POST /stock-adjustments — adjustment record
 *
 * All DB calls are mocked. No live DB required.
 * Runner: npx vitest run src/__tests__/smoke.inventory.test.js
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';

// Mock both pool paths used by inventory.routes.js
vi.mock('../config/db.js',         () => ({ default: { query: vi.fn() } }));
vi.mock('../modules/shared/db.js', () => ({ default: { query: vi.fn(), connect: vi.fn() } }));

// Mock the repository / service dependencies so tests stay unit-level
vi.mock('../modules/inventory/repositories/inventoryItem.repository.js', () => ({
  default: {
    getNextCode: vi.fn().mockResolvedValue('ITM-0042'),
    create:      vi.fn(),
    findAll:     vi.fn(),
    findById:    vi.fn(),
    update:      vi.fn(),
  },
}));
vi.mock('../modules/inventory/repositories/stockLedger.repository.js', () => ({
  default: {
    record:          vi.fn(),
    findAll:         vi.fn(),
    createEntry:     vi.fn(),
    resolveStockOwnership: vi.fn(),
    getStockSummary: vi.fn(),
    getLowStockItems: vi.fn(),
  },
}));
vi.mock('../modules/inventory/services/rmIssue.service.js', () => ({
  default: { create: vi.fn(), findAll: vi.fn(), findById: vi.fn() },
}));
vi.mock('../services/ValidationEngineService.js', () => ({
  validate: vi.fn().mockResolvedValue({ valid: true, errors: [] }),
}));
vi.mock('../services/RuleEngineService.js', () => ({
  evaluateRules: vi.fn().mockResolvedValue([]),
}));
vi.mock('../services/AuditService.js', () => ({
  logAudit: vi.fn(),
}));

import request from 'supertest';
import pool    from '../config/db.js';
import sharedPool from '../modules/shared/db.js';
import itemRepo from '../modules/inventory/repositories/inventoryItem.repository.js';
import stockLedgerRepo from '../modules/inventory/repositories/stockLedger.repository.js';

import inventoryRoutes from '../modules/inventory/routes/inventory.routes.js';
import { buildApp }    from './helpers/testApp.js';
import { verifyToken } from '../middlewares/auth.middleware.js';
import { adminToken, employeeToken } from './helpers/tokens.js';

const app = buildApp(['/api/inventory', verifyToken, inventoryRoutes]);

const FULL_PERMISSION = {
  can_view: true, can_add: true, can_edit: true,
  can_delete: true, can_approve: true, can_export: true,
};

const ACTIVE_USER = { is_active: true, logout_at: null, company_id: null, branch_id: null };

// Permission passthrough: verifyToken active-check → user-level lookup → role-level lookup → allow
const passthrough = () => {
  pool.query
    .mockResolvedValueOnce({ rows: [ACTIVE_USER] }) // verifyToken active-check
    .mockResolvedValueOnce({ rows: [] })             // requirePermission: user-level
    .mockResolvedValueOnce({ rows: [FULL_PERMISSION] });            // requirePermission: role-level
};

// Stock movement needs a company scope (a login with none gets 403 — see
// integration.stockMovementTenantScope.test.js). verifyToken takes it from the
// user row when the token carries no company claim.
const passthroughWithCompany = () => {
  pool.query
    .mockResolvedValueOnce({ rows: [{ ...ACTIVE_USER, company_id: 1 }] }) // verifyToken active-check
    .mockResolvedValueOnce({ rows: [] })                                   // requirePermission: user-level
    .mockResolvedValueOnce({ rows: [FULL_PERMISSION] });                   // requirePermission: role-level
  // Item and warehouse ownership is the repository's job; it is mocked here
  // with the rest of the repository, and proven against the real DB elsewhere.
  stockLedgerRepo.resolveStockOwnership.mockResolvedValue(1);
};

const ITEM = {
  id: 1, item_code: 'ITM-0042', item_name: 'Copper Wire 2.5mm',
  category: 'Raw Material', uom: 'KG', quantity_on_hand: 500,
  reorder_level: 50, unit_cost: 185, created_at: new Date().toISOString(),
};

beforeEach(() => vi.resetAllMocks());

// ── Auth gates ──────────────────────────────────────────────────────────────────

describe('Auth gates — inventory endpoints require JWT', () => {
  it('GET /items returns 401 without token', async () => {
    const res = await request(app).get('/api/inventory/items');
    expect(res.status).toBe(401);
  });

  it('POST /items returns 401 without token', async () => {
    const res = await request(app).post('/api/inventory/items').send({ item_name: 'Test' });
    expect(res.status).toBe(401);
  });

  it('POST /stock/movement returns 401 without token', async () => {
    const res = await request(app).post('/api/inventory/stock/movement').send({});
    expect(res.status).toBe(401);
  });
});

// ── Item list ───────────────────────────────────────────────────────────────────

describe('GET /api/inventory/items', () => {
  it('200 returns item list for authorised user', async () => {
    passthrough();
    itemRepo.findAll.mockResolvedValue([ITEM]);

    const res = await request(app).get('/api/inventory/items')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });
});

// ── Item create ─────────────────────────────────────────────────────────────────

describe('POST /api/inventory/items', () => {
  it('201 creates item with auto-generated item_code', async () => {
    passthrough();
    // vi.resetAllMocks() clears factory-set mockResolvedValue — restore both services
    const { validate } = await import('../services/ValidationEngineService.js');
    validate.mockResolvedValueOnce({ valid: true, errors: [] });
    const { evaluateRules } = await import('../services/RuleEngineService.js');
    evaluateRules.mockResolvedValue([]);
    itemRepo.create.mockResolvedValue(ITEM);

    const res = await request(app).post('/api/inventory/items')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        item_name: 'Copper Wire 2.5mm', category: 'Raw Material',
        uom: 'KG', reorder_level: 50, unit_cost: 185,
      });

    expect([200, 201]).toContain(res.status);
    expect(res.body.item_code).toBe('ITM-0042');
  });

  it('422 when ValidationEngine rejects the payload', async () => {
    passthrough();
    const { validate } = await import('../services/ValidationEngineService.js');
    validate.mockResolvedValueOnce({
      valid: false,
      errors: [{ field: 'item_name', message: 'Required' }],
    });

    const res = await request(app).post('/api/inventory/items')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ category: 'Raw Material' }); // missing item_name

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(res.body.errors)).toBe(true);
  });
});

// ── Stock movement ──────────────────────────────────────────────────────────────
// The route uses sharedPool.connect() for a transaction.
// movement_type is compared as === 'IN'; any other value triggers the balance check.

describe('POST /api/inventory/stock/movement', () => {
  it('201 records a stock-in transaction', async () => {
    passthroughWithCompany();
    // A receipt adds stock, so there is nothing to check availability against:
    // the handler goes straight from BEGIN to the ledger write. This fixture
    // used to send movement_type 'stock_in', which the route does not recognise
    // (it compares against 'IN', and the UI sends 'IN'), so the test was in fact
    // exercising the ISSUE path and passing only because both branches happened
    // to make the same single balance query.
    const mockClient = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })   // BEGIN
        .mockResolvedValueOnce({ rows: [] }),  // COMMIT
      release: vi.fn(),
    };
    sharedPool.connect.mockResolvedValueOnce(mockClient);

    const res = await request(app).post('/api/inventory/stock/movement')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        item_id: 1, movement_type: 'IN', quantity: 100,
        reference_number: 'GRN-2026-001', warehouse_id: 1,
      });

    expect([200, 201]).toContain(res.status);
  });

  it('201 records a stock-out transaction against free stock', async () => {
    passthroughWithCompany();
    // An issue asks two questions now, not one: what is on hand, and how much of
    // it is already reserved. 10000 on hand with nothing reserved is all free.
    const mockClient = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })                        // BEGIN
        .mockResolvedValueOnce({ rows: [{ on_hand: '10000' }] })     // availability: on hand
        .mockResolvedValueOnce({ rows: [{ reserved: '0' }] })        // availability: reserved
        .mockResolvedValueOnce({ rows: [] }),                        // COMMIT
      release: vi.fn(),
    };
    sharedPool.connect.mockResolvedValueOnce(mockClient);

    const res = await request(app).post('/api/inventory/stock/movement')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        item_id: 1, movement_type: 'OUT', quantity: 20,
        reference_number: 'ISS-2026-001', warehouse_id: 1,
      });

    expect([200, 201]).toContain(res.status);
  });

  it('422 refuses an issue that would eat stock reserved for someone else', async () => {
    passthroughWithCompany();
    // 100 on hand, 90 of it spoken for: only 10 is issuable without naming the
    // reservation being drawn on.
    const mockClient = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })                      // BEGIN
        .mockResolvedValueOnce({ rows: [{ on_hand: '100' }] })     // availability: on hand
        .mockResolvedValueOnce({ rows: [{ reserved: '90' }] })     // availability: reserved
        .mockResolvedValueOnce({ rows: [] }),                      // ROLLBACK
      release: vi.fn(),
    };
    sharedPool.connect.mockResolvedValueOnce(mockClient);

    const res = await request(app).post('/api/inventory/stock/movement')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        item_id: 1, movement_type: 'OUT', quantity: 50,
        reference_number: 'ISS-2026-002', warehouse_id: 1,
      });

    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/reserved/i);
  });
});

// ── Stock summary ───────────────────────────────────────────────────────────────

describe('GET /api/inventory/stock/summary', () => {
  it('200 returns stock summary', async () => {
    passthrough();
    stockLedgerRepo.getStockSummary.mockResolvedValue({
      total_items: 42, total_value: 195000, low_stock_count: 3,
    });

    const res = await request(app).get('/api/inventory/stock/summary')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
  });
});

// ── Low-stock alert ─────────────────────────────────────────────────────────────

describe('GET /api/inventory/stock/low-stock', () => {
  it('200 returns items below reorder level', async () => {
    passthrough();
    stockLedgerRepo.getLowStockItems.mockResolvedValue([ITEM]);

    const res = await request(app).get('/api/inventory/stock/low-stock')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });
});

// ── Stock adjustment ────────────────────────────────────────────────────────────

describe('POST /api/inventory/stock-adjustments', () => {
  it('201 creates stock adjustment record', async () => {
    passthroughWithCompany();
    // The store is required now and must belong to the caller's company, and
    // every item must too (10 Dec 26 store-access pass).
    sharedPool.query
      .mockResolvedValueOnce({ rows: [{ id: 1, company_id: 1, name: 'Main', department_id: null }] }) // store
      .mockResolvedValueOnce({ rows: [{ id: 1 }] });                                                  // items owned
    const adj = {
      id: 10, adjustment_number: 'ADJ-2026-001',
      adjustment_type: 'increase', reason: 'Flood damage', adjustment_date: '2026-05-01',
    };
    // Route uses sharedPool.connect() for the INSERT transaction
    const mockClient = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })      // BEGIN
        .mockResolvedValueOnce({ rows: [adj] })   // INSERT stock_adjustments
        .mockResolvedValueOnce({ rows: [] })       // INSERT stock_adjustment_items
        .mockResolvedValueOnce({ rows: [] }),      // COMMIT
      release: vi.fn(),
    };
    sharedPool.connect.mockResolvedValueOnce(mockClient);

    const res = await request(app).post('/api/inventory/stock-adjustments')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        adjustment_type: 'addition', reason: 'Flood damage',
        adjustment_date: '2026-05-01', warehouse_id: 1,
        items: [{ item_id: 1, quantity: 15, remarks: 'Water damage' }],
      });

    expect([200, 201]).toContain(res.status);
  });
});
