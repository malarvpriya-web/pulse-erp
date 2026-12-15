/**
 * TCO per component (owner, 14 Dec 26): freight and ordering charges are entered
 * on each purchase-order line, stored as "not recorded" when blank, kept out of
 * the PO total, and then used by the cost-of-ownership comparison for THAT
 * component instead of the company defaults in Procurement Settings.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

if (!process.env.DATABASE_URL) {
  const here = dirname(fileURLToPath(import.meta.url));
  const pw = readFileSync(resolve(here, '../../.env'), 'utf8').match(/^DB_PASSWORD=(.*)$/m)?.[1]?.trim();
  if (!pw) throw new Error('DB_PASSWORD not found in backend/.env — this suite needs a real database.');
  process.env.DB_PASSWORD = pw;
}

vi.mock('../middlewares/auth.middleware.js', async (importOriginal) => {
  const orig = await importOriginal();
  return { ...orig, requirePermission: () => (_req, _res, next) => next() };
});
vi.mock('../modules/procurement/procurement.authz.js', async (importOriginal) => {
  const orig = await importOriginal();
  return { ...orig, requireProcurement: () => (_req, _res, next) => next() };
});

const { default: pool }              = await import('../config/db.js');
const { default: procurementRouter } = await import('../modules/procurement/routes/procurement.routes.js');

const TAG = 'ZZPOCHG';
let C, item, item2, vend, wh;

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user  = { userId: 1, id: 1, role: 'admin', roles: ['admin'], company_id: C };
    req.scope = { company_id: C };
    next();
  });
  a.use('/procurement', procurementRouter);
  return a;
}

async function sweep() {
  const { rows } = await pool.query(`SELECT id FROM companies WHERE code LIKE $1`, [`${TAG}%`]);
  const co = rows.map(r => r.id);
  if (!co.length) return;
  const grns = `SELECT g.id FROM goods_receipt_notes g JOIN purchase_orders po ON po.id = g.po_id WHERE po.company_id = ANY($1)`;
  await pool.query(`DELETE FROM stock_ledger WHERE item_id IN (SELECT id FROM inventory_items WHERE company_id = ANY($1))`, [co]).catch(() => {});
  await pool.query(`DELETE FROM inventory_batches WHERE item_id IN (SELECT id FROM inventory_items WHERE company_id = ANY($1))`, [co]).catch(() => {});
  await pool.query(`DELETE FROM ncr_reports WHERE grn_id IN (${grns})`, [co]).catch(() => {});
  await pool.query(`DELETE FROM grn_items WHERE grn_id IN (${grns})`, [co]);
  await pool.query(`DELETE FROM goods_receipt_notes WHERE id IN (${grns})`, [co]);
  await pool.query(`DELETE FROM purchase_order_items WHERE po_id IN (SELECT id FROM purchase_orders WHERE company_id = ANY($1))`, [co]);
  await pool.query(`DELETE FROM purchase_orders WHERE company_id = ANY($1)`, [co]);
  await pool.query(`DELETE FROM item_vendor_prices WHERE company_id = ANY($1)`, [co]);
  await pool.query(`DELETE FROM procurement_settings WHERE company_id = ANY($1)`, [co]);
  await pool.query(`DELETE FROM audit_logs WHERE company_id = ANY($1)`, [co]).catch(() => {});
  await pool.query(`DELETE FROM inventory_items WHERE company_id = ANY($1)`, [co]);
  await pool.query(`DELETE FROM vendors WHERE company_id = ANY($1)`, [co]);
  await pool.query(`DELETE FROM warehouses WHERE company_id = ANY($1)`, [co]).catch(() => {});
  await pool.query(`DELETE FROM companies WHERE id = ANY($1)`, [co]);
}

beforeAll(async () => {
  await sweep();
  C = (await pool.query(`INSERT INTO companies (name, code) VALUES ($1, $2) RETURNING id`, [`${TAG} Co`, `${TAG}A`])).rows[0].id;
  const mk = async (code, name) => (await pool.query(
    `INSERT INTO inventory_items (item_code, item_name, company_id, unit_of_measure, standard_cost)
     VALUES ($1, $2, $3, 'NOS', 100) RETURNING id`, [code, name, C])).rows[0].id;
  item  = await mk(`${TAG}-1`, `${TAG} frame`);
  item2 = await mk(`${TAG}-2`, `${TAG} washer`);
  wh = (await pool.query(`INSERT INTO warehouses (name, company_id) VALUES ($1, $2) RETURNING id`, [`${TAG} store`, C])).rows[0].id;
  vend = (await pool.query(`INSERT INTO vendors (vendor_name, company_id) VALUES ($1, $2) RETURNING id`, [`${TAG} vendor`, C])).rows[0].id;
  await pool.query(`INSERT INTO item_vendor_prices (item_id, vendor_id, unit_price, currency, company_id) VALUES ($1,$2,100,'INR',$3)`, [item, vend, C]);
});
afterAll(sweep);

describe('PO line freight and ordering charges', () => {
  let poId;

  it('stores per-line charges, keeps blank as NULL, and leaves the PO total alone', async () => {
    const r = await request(app()).post('/procurement/purchase-orders').send({
      supplier_id: vend, order_date: '2026-12-14',
      lines: [
        { item_id: item,  quantity: 10, unit_price: 100, gst_rate: 18, freight_amount: 250, ordering_charges: 400 },
        { item_id: item2, quantity: 5,  unit_price: 20,  gst_rate: 18, freight_amount: '', ordering_charges: 0 },
      ],
    });
    expect(r.status).toBe(201);
    poId = r.body.id;
    const byItem = Object.fromEntries(r.body.items.map(l => [l.item_id, l]));
    expect(Number(byItem[item].freight_amount)).toBe(250);
    expect(Number(byItem[item].ordering_charges)).toBe(400);
    expect(byItem[item2].freight_amount).toBeNull();          // blank = not recorded
    expect(Number(byItem[item2].ordering_charges)).toBe(0);   // a real zero
    // Goods 1,000 + 100 = 1,100, GST 18% → 1,298. Charges are not in it.
    expect(Number(r.body.total_amount)).toBe(1298);
    expect(Number(r.body.freight_amount)).toBe(250);          // header = sum of line freight
  });

  it('refuses a negative charge with a 400', async () => {
    const r = await request(app()).post('/procurement/purchase-orders').send({
      supplier_id: vend, lines: [{ item_id: item, quantity: 1, unit_price: 100, freight_amount: -5 }],
    });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('BAD_LINE_CHARGE');
  });

  it('the cost-of-ownership advisory uses this component\'s recorded freight and ordering cost', async () => {
    const r = await request(app()).post('/procurement/tco/advisory')
      .send({ vendor_id: vend, lines: [{ item_id: item, quantity: 10, rate: 100 }] });
    expect(r.status).toBe(200);
    const line = r.body.lines[0];
    // 250 freight over 10 units on the last order = 25 per unit x 10.
    expect(line.chosen_freight.source).toBe('observed');
    expect(line.chosen_freight.amount).toBe(250);
    expect(line.chosen_completeness).toBe('complete');
    // Ordering cost came from the PO line (400), so no company-default assumption.
    expect(line.chosen_assumptions.join(' ')).not.toMatch(/Ordering cost at the company default/);
    expect(r.body.basis.ordering_rule).toMatch(/this component/);
  });

  it('a draft edit keeps the charges it is sent', async () => {
    const r = await request(app()).put(`/procurement/purchase-orders/${poId}`).send({
      supplier_id: vend,
      lines: [{ item_id: item, quantity: 10, unit_price: 100, gst_rate: 18, freight_amount: 300, ordering_charges: '' }],
    });
    expect(r.status).toBe(200);
    expect(Number(r.body.items[0].freight_amount)).toBe(300);
    expect(r.body.items[0].ordering_charges).toBeNull();
    expect(Number(r.body.freight_amount)).toBe(300);
  });

  it('a goods receipt stores inspection cost per line and the comparison then uses it', async () => {
    await pool.query(`UPDATE purchase_orders SET status = 'approved' WHERE id = $1`, [poId]);
    const { rows: [line] } = await pool.query(`SELECT id FROM purchase_order_items WHERE po_id = $1 AND item_id = $2`, [poId, item]);
    const bad = await request(app()).post('/procurement/grn').send({
      po_id: poId, warehouse_id: wh,
      items: [{ po_item_id: line.id, item_id: item, quantity_received: 4, quantity_rejected: 0, rate: 100, inspection_cost: -1 }],
    });
    expect(bad.status).toBe(400);
    const g = await request(app()).post('/procurement/grn').send({
      po_id: poId, warehouse_id: wh,
      items: [{ po_item_id: line.id, item_id: item, quantity_received: 4, quantity_rejected: 0, rate: 100, inspection_cost: 180 }],
    });
    expect(g.status).toBe(201);
    const { rows: [gi] } = await pool.query(`SELECT inspection_cost FROM grn_items WHERE po_item_id = $1`, [line.id]);
    expect(Number(gi.inspection_cost)).toBe(180);

    const r = await request(app()).post('/procurement/tco/advisory')
      .send({ vendor_id: vend, lines: [{ item_id: item, quantity: 10, rate: 100 }] });
    expect(r.status).toBe(200);
    expect(r.body.lines[0].chosen_assumptions.join(' ')).not.toMatch(/Inspection cost at the company default/);
    expect(r.body.basis.inspection_rule).toMatch(/goods receipts of this component/);
  });
});
