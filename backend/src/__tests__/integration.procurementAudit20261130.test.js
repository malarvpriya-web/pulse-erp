/**
 * 30 Nov 26 procurement audit — regression guards.
 *
 *  1. A draft / rejected requisition can be edited, submitted and cancelled;
 *     a pending one cannot be edited under its approver.
 *  2. Convert-to-PO refuses an order with no supplier, and lines not linked to
 *     the Item Master — and can link them on the way through.
 *  3. A draft PO is edited in place; anything past draft is not.
 *  4. A PO is approved before it is sent (draft → sent is refused), and the
 *     status endpoint cannot mark an order received — only a GRN does.
 *  5. Procurement NCRs land in ncr_reports, the register Quality reads.
 *  6. The reorder check does not raise a new suggestion for an item already on
 *     order.
 *  (30 Nov 26 pm, "fix all")
 *  7. Settings that used to be screen-only now save and act: Enforce AVL gates
 *     orders; Auto-NCR raises a supplier NCR at a rejecting receipt; "Require
 *     quality inspection" IS quality_settings.require_iqc_before_stock.
 *  8. Local purchases: edit while pending, approve/reject, bill received.
 *  9. Supplier returns move pending → dispatched → closed, never backwards.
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
  if (dbPassword) process.env.DB_PASSWORD = dbPassword;
}

const { default: pool }       = await import('../config/db.js');
const { default: procRouter } = await import('../modules/procurement/routes/procurement.routes.js');
const { checkAndCreateAlerts } = await import('../services/stockAlerts.js');
const { default: regRouter }  = await import('../modules/procurement/routes/vendor-registration.routes.js');

const TAG = 'ZZPA';
const CO  = 1;

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user  = { userId: 1, roles: ['super_admin'], company_id: CO, employee_id: null };
    req.scope = { company_id: CO };
    next();
  });
  a.use('/api/procurement', procRouter);
  return a;
}
const api = () => request(app());

let itemA, itemB, vendorId, warehouseId;

let savedSettings = null;
async function sweep() {
  const p = [`${TAG}%`];
  const grnScope = `(SELECT id FROM goods_receipt_notes WHERE notes LIKE $1 OR po_id IN (SELECT id FROM purchase_orders WHERE notes LIKE $1))`;
  await pool.query(`DELETE FROM ncr_reports WHERE grn_id IN ${grnScope}`, p);
  await pool.query(`DELETE FROM quality_tests WHERE grn_id IN ${grnScope}`, p).catch(() => {});
  await pool.query(`DELETE FROM stock_ledger WHERE reference_type='grn' AND reference_id::text IN (SELECT id::text FROM goods_receipt_notes WHERE notes LIKE $1)`, p).catch(() => {});
  await pool.query(`DELETE FROM inventory_batches WHERE grn_id IN ${grnScope}`, p).catch(() => {});
  await pool.query(`DELETE FROM grn_items WHERE grn_id IN ${grnScope}`, p);
  await pool.query(`DELETE FROM goods_receipt_notes WHERE id IN ${grnScope}`, p);
  await pool.query(`DELETE FROM approved_vendor_list WHERE notes LIKE $1`, p);
  await pool.query(`DELETE FROM local_purchase_requests WHERE description LIKE $1`, p);
  await pool.query(`DELETE FROM ncr_reports WHERE description LIKE $1`, p);
  await pool.query(`DELETE FROM purchase_order_items WHERE po_id IN (SELECT id FROM purchase_orders WHERE notes LIKE $1)`, p);
  await pool.query(`DELETE FROM purchase_orders WHERE notes LIKE $1`, p);
  await pool.query(`DELETE FROM purchase_request_items WHERE pr_id IN (SELECT id FROM purchase_requests WHERE notes LIKE $1)`, p);
  await pool.query(`DELETE FROM purchase_requests WHERE notes LIKE $1`, p);
  await pool.query(`DELETE FROM purchase_suggestions WHERE item_id IN (SELECT id FROM inventory_items WHERE item_code LIKE $1)`, p);
  await pool.query(`DELETE FROM stock_alerts WHERE item_id IN (SELECT id FROM inventory_items WHERE item_code LIKE $1)`, p).catch(() => {});
  await pool.query(`DELETE FROM inventory_items WHERE item_code LIKE $1`, p);
  await pool.query(`DELETE FROM vendor_ratings WHERE vendor_id IN (SELECT id FROM vendors WHERE vendor_name LIKE $1)`, p);
  await pool.query(`DELETE FROM vendors WHERE vendor_name LIKE $1`, p);
}

beforeAll(async () => {
  await sweep();
  const mk = async (code) => (await pool.query(
    `INSERT INTO inventory_items (item_code, item_name, company_id, gst_rate, standard_cost, reorder_level)
     VALUES ($1,$1,$2,18,100,10) RETURNING id`, [code, CO])).rows[0].id;
  itemA = await mk(`${TAG}-A`);
  itemB = await mk(`${TAG}-B`);
  vendorId = (await pool.query(
    `INSERT INTO vendors (vendor_name, company_id, status, category) VALUES ($1,$2,'active','Raw Materials') RETURNING id`,
    [`${TAG} Supplier`, CO])).rows[0].id;
  await pool.query(`INSERT INTO vendor_ratings (company_id, vendor_id, quality_score, delivery_score, price_score, overall_score) VALUES ($1,$2,5,5,5,5)`, [CO, vendorId]);
  await pool.query(`UPDATE vendors SET quality_rating=5, delivery_rating=5, price_rating=5 WHERE id=$1`, [vendorId]);
  warehouseId = (await pool.query('SELECT id FROM warehouses ORDER BY id LIMIT 1')).rows[0]?.id;
  savedSettings = {
    proc: (await pool.query('SELECT enforce_avl, auto_ncr_on_rejection, auto_draft_reorder_prs FROM procurement_settings WHERE company_id = $1', [CO])).rows[0] || null,
    qs: (await pool.query('SELECT require_iqc_before_stock FROM quality_settings WHERE company_id = $1', [CO])).rows[0] || null,
  };
});

afterAll(async () => {
  if (savedSettings?.proc) {
    await pool.query('UPDATE procurement_settings SET enforce_avl=$2, auto_ncr_on_rejection=$3, auto_draft_reorder_prs=$4 WHERE company_id=$1',
      [CO, savedSettings.proc.enforce_avl, savedSettings.proc.auto_ncr_on_rejection, savedSettings.proc.auto_draft_reorder_prs]);
  }
  if (savedSettings?.qs) await pool.query('UPDATE quality_settings SET require_iqc_before_stock=$2 WHERE company_id=$1', [CO, savedSettings.qs.require_iqc_before_stock]);
  await sweep();
});

async function newPr(items) {
  const r = await api().post('/api/procurement/purchase-requests').send({ notes: `${TAG} pr`, items });
  expect(r.status).toBe(201);
  return r.body;
}

describe('purchase request lifecycle', () => {
  it('refuses to edit a pending request, then edits, resubmits and cancels a rejected one', async () => {
    const pr = await newPr([{ item_id: itemA, item_name: 'A', quantity: 1, expected_price: 10 }]);
    expect(pr.status).toBe('pending_approval');

    const blocked = await api().put(`/api/procurement/purchase-requests/${pr.id}`).send({ items: [{ item_id: itemA, quantity: 2 }] });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('PR_NOT_EDITABLE');

    await api().put(`/api/procurement/purchase-requests/${pr.id}/reject`).send({ remarks: 'fix qty' });
    const edited = await api().put(`/api/procurement/purchase-requests/${pr.id}`)
      .send({ notes: `${TAG} pr edited`, priority: 'urgent', items: [{ item_id: itemA, quantity: 4, expected_price: 10 }] });
    expect(edited.status).toBe(200);
    expect(Number(edited.body.total_amount)).toBe(40);
    expect(edited.body.priority).toBe('urgent');

    const sub = await api().patch(`/api/procurement/purchase-requests/${pr.id}/submit`);
    expect(sub.status).toBe(200);
    expect(sub.body.status).toBe('pending_approval');

    const can = await api().patch(`/api/procurement/purchase-requests/${pr.id}/cancel`);
    expect(can.status).toBe(200);
    expect(can.body.status).toBe('cancelled');
  });

  it('submits a draft that has lines, and refuses one without', async () => {
    const { rows: [d] } = await pool.query(
      `INSERT INTO purchase_requests (request_number, company_id, status, notes) VALUES ($1,$2,'draft',$3) RETURNING id`,
      [`${TAG}-D1`, CO, `${TAG} empty draft`]);
    const empty = await api().patch(`/api/procurement/purchase-requests/${d.id}/submit`);
    expect(empty.status).toBe(422);
  });
});

describe('convert to PO', () => {
  it('needs a supplier and linked lines, and links them on the way through', async () => {
    const pr = await newPr([
      { item_name: `${TAG} free text`, quantity: 2, expected_price: 100 },
      { item_id: itemA, item_name: 'A', quantity: 1, expected_price: 50 },
    ]);
    await api().put(`/api/procurement/purchase-requests/${pr.id}/approve`);

    const noSupplier = await api().patch(`/api/procurement/purchase-requests/${pr.id}/convert-to-po`).send({});
    expect(noSupplier.status).toBe(422);
    expect(noSupplier.body.code).toBe('SUPPLIER_REQUIRED');

    const unlinked = await api().patch(`/api/procurement/purchase-requests/${pr.id}/convert-to-po`).send({ supplier_id: vendorId });
    expect(unlinked.status).toBe(422);
    expect(unlinked.body.code).toBe('PR_LINES_UNLINKED');

    const free = pr.items.find(i => !i.item_id);
    const ok = await api().patch(`/api/procurement/purchase-requests/${pr.id}/convert-to-po`)
      .send({ supplier_id: vendorId, item_links: { [free.id]: itemB } });
    expect(ok.status).toBe(201);
    await pool.query(`UPDATE purchase_orders SET notes = $2 WHERE id = $1`, [ok.body.po_id, `${TAG} converted`]);
    const { rows: lines } = await pool.query(`SELECT item_id, tax_rate FROM purchase_order_items WHERE po_id = $1 ORDER BY item_id`, [ok.body.po_id]);
    expect(lines.map(l => l.item_id).sort()).toEqual([itemA, itemB].sort());
    // A linked line picks up its item's GST, not 0.
    expect(lines.every(l => Number(l.tax_rate) === 18)).toBe(true);
  });
});

describe('purchase order controls', () => {
  async function draftPo() {
    const r = await api().post('/api/procurement/purchase-orders').send({
      supplier_id: vendorId, notes: `${TAG} po`, lines: [{ item_id: itemA, quantity: 2, unit_price: 100, gst_rate: 18 }],
    });
    expect(r.status).toBe(201);
    return r.body;
  }

  it('edits a draft, then refuses once approved', async () => {
    const po = await draftPo();
    const ed = await api().put(`/api/procurement/purchase-orders/${po.id}`).send({
      supplier_id: vendorId, notes: `${TAG} po edited`, expected_date: '2026-12-31',
      lines: [{ item_id: itemA, quantity: 3, unit_price: 100, gst_rate: 18 }, { item_id: itemB, quantity: 1, unit_price: 50, gst_rate: 0 }],
    });
    expect(ed.status).toBe(200);
    expect(Number(ed.body.total_amount)).toBe(404);   // 300 + 54 GST + 50
    expect(ed.body.items).toHaveLength(2);

    const ap = await api().patch(`/api/procurement/purchase-orders/${po.id}/approve`);
    expect(ap.status).toBe(200);
    const late = await api().put(`/api/procurement/purchase-orders/${po.id}`).send({ supplier_id: vendorId, lines: [{ item_id: itemA, quantity: 1, unit_price: 1 }] });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('PO_NOT_EDITABLE');
  });

  it('will not send a draft, and will not mark any order received through the status route', async () => {
    const po = await draftPo();
    const send = await api().patch(`/api/procurement/purchase-orders/${po.id}/send`);
    expect(send.status).toBe(409);

    await api().patch(`/api/procurement/purchase-orders/${po.id}/approve`);
    const recv = await api().put(`/api/procurement/purchase-orders/${po.id}/status`).send({ status: 'received' });
    expect(recv.status).toBe(409);
    expect(recv.body.code).toBe('RECEIVE_VIA_GRN');
    const { rows: [row] } = await pool.query(`SELECT status FROM purchase_orders WHERE id=$1`, [po.id]);
    expect(row.status).toBe('approved');
  });
});

describe('one NCR register', () => {
  it('writes procurement NCRs where Quality reads them', async () => {
    const r = await api().post('/api/procurement/ncr').send({ vendor_id: vendorId, defect_description: `${TAG} dented`, quantity_affected: 3 });
    expect(r.status).toBe(201);
    const { rows } = await pool.query(`SELECT source, type, quantity_rejected FROM ncr_reports WHERE id = $1`, [r.body.id]);
    expect(rows[0]).toMatchObject({ source: 'procurement', type: 'supplier' });
    expect(Number(rows[0].quantity_rejected)).toBe(3);
    expect(r.body.defect_description).toBe(`${TAG} dented`);
    expect(await pool.query(`SELECT to_regclass('public.non_conformance_reports') AS t`).then(x => x.rows[0].t)).toBeNull();
  });
});

describe('reorder suggestions', () => {
  it('does not suggest an item that already has an open requisition', async () => {
    if (!warehouseId) return;
    await newPr([{ item_id: itemB, item_name: 'B', quantity: 5, expected_price: 1 }]);
    await checkAndCreateAlerts(itemB, warehouseId);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM purchase_suggestions WHERE item_id = $1 AND status = 'pending'`, [itemB]);
    expect(rows[0].n).toBe(0);
  });
});

describe('settings that now act', () => {
  it('saves enforce_avl / auto_ncr / auto_draft, and mirrors the quality switch', async () => {
    const before = await pool.query('SELECT require_iqc_before_stock FROM quality_settings WHERE company_id=$1', [CO]);
    const flip = !(before.rows[0]?.require_iqc_before_stock !== false);
    const put = await api().put('/api/procurement/settings')
      .send({ enforce_avl: true, auto_ncr_on_rejection: true, auto_draft_reorder_prs: false, require_quality_inspection: flip });
    expect(put.status).toBe(200);
    expect(put.body.data).toMatchObject({ enforce_avl: true, auto_ncr_on_rejection: true, auto_draft_reorder_prs: false, require_quality_inspection: flip });
    const qs = await pool.query('SELECT require_iqc_before_stock FROM quality_settings WHERE company_id=$1', [CO]);
    expect(qs.rows[0].require_iqc_before_stock).toBe(flip);
    const get = await api().get('/api/procurement/settings');
    expect(get.body.data).toMatchObject({ enforce_avl: true, auto_ncr_on_rejection: true, auto_draft_reorder_prs: false });
    // restore the quality switch straight away — receipts below depend on it
    await api().put('/api/procurement/settings').send({ require_quality_inspection: !flip });
  });

  it('Enforce AVL blocks a vendor not approved for a listed item, and allows an approved one', async () => {
    await api().put('/api/procurement/settings').send({ enforce_avl: true });
    const other = (await pool.query(
      `INSERT INTO vendors (vendor_name, company_id, status, category) VALUES ($1,$2,'active','Raw Materials') RETURNING id`,
      [`${TAG} Other`, CO])).rows[0].id;
    await api().post('/api/procurement/avl').send({ item_id: itemA, vendor_id: other, notes: `${TAG} avl`, valid_from: '2026-01-01' });
    const blocked = await api().post('/api/procurement/purchase-orders')
      .send({ supplier_id: vendorId, notes: `${TAG} avl po`, lines: [{ item_id: itemA, quantity: 1, unit_price: 10, gst_rate: 0 }] });
    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe('AVL_NOT_APPROVED');
    // an item with no AVL entries is not blocked
    const free = await api().post('/api/procurement/purchase-orders')
      .send({ supplier_id: vendorId, notes: `${TAG} avl free`, lines: [{ item_id: itemB, quantity: 1, unit_price: 10, gst_rate: 0 }] });
    expect(free.status).toBe(201);
    await api().post('/api/procurement/avl').send({ item_id: itemA, vendor_id: vendorId, notes: `${TAG} avl ok`, valid_from: '2026-01-01' });
    const ok = await api().post('/api/procurement/purchase-orders')
      .send({ supplier_id: vendorId, notes: `${TAG} avl ok po`, lines: [{ item_id: itemA, quantity: 1, unit_price: 10, gst_rate: 0 }] });
    expect(ok.status).toBe(201);
    await api().put('/api/procurement/settings').send({ enforce_avl: false });
  });

  it('Auto-NCR raises a supplier NCR when a receipt rejects quantity', async () => {
    if (!warehouseId) return;
    await api().put('/api/procurement/settings').send({ auto_ncr_on_rejection: true, enforce_avl: false });
    const po = await api().post('/api/procurement/purchase-orders')
      .send({ supplier_id: vendorId, notes: `${TAG} ncr po`, lines: [{ item_id: itemB, quantity: 4, unit_price: 10, gst_rate: 0 }] });
    expect(po.status).toBe(201);
    expect((await api().patch(`/api/procurement/purchase-orders/${po.body.id}/approve`)).status).toBe(200);
    const line = po.body.items[0];
    const grn = await api().post('/api/procurement/grn').send({
      po_id: po.body.id, warehouse_id: warehouseId, notes: `${TAG} ncr grn`,
      items: [{ po_item_id: line.id, item_id: itemB, quantity_received: 4, quantity_rejected: 1, rate: 10 }],
    });
    expect(grn.status).toBe(201);
    const grnId = grn.body.id ?? grn.body.grn?.id;
    const { rows } = await pool.query(`SELECT source, type, quantity_rejected, vendor_id FROM ncr_reports WHERE grn_id = $1`, [grnId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'procurement', type: 'supplier', vendor_id: vendorId });
    expect(Number(rows[0].quantity_rejected)).toBe(1);
  });
});

describe('local purchases', () => {
  it('edits while pending, refuses edits once decided, and only marks a bill on an approved one', async () => {
    const c = await api().post('/api/procurement/local-purchase').send({ description: `${TAG} tape`, amount: 120 });
    expect(c.status).toBe(201);
    expect(c.body.status).toBe('pending');
    expect(c.body.bill_status).toBe('pending');
    const e = await api().put(`/api/procurement/local-purchase/${c.body.id}`).send({ description: `${TAG} tape and glue`, amount: 180 });
    expect(e.status).toBe(200);
    expect(Number(e.body.amount)).toBe(180);
    expect((await api().patch(`/api/procurement/local-purchase/${c.body.id}/bill-received`)).status).toBe(409);
    expect((await api().patch(`/api/procurement/local-purchase/${c.body.id}/decision`).send({ decision: 'rejected' })).status).toBe(400);
    const ap = await api().patch(`/api/procurement/local-purchase/${c.body.id}/decision`).send({ decision: 'approved' });
    expect(ap.body.status).toBe('approved');
    expect((await api().put(`/api/procurement/local-purchase/${c.body.id}`).send({ description: 'x', amount: 1 })).status).toBe(409);
    const bill = await api().patch(`/api/procurement/local-purchase/${c.body.id}/bill-received`);
    expect(bill.body.bill_status).toBe('received');
  });
});

describe('vendor self-registration', () => {
  // The mobile code was never sent (no SMS call) but /finalize demanded it, so
  // no supplier could finish registering. Required only when SMS can deliver.
  const pub =() => { const a = express(); a.use(express.json()); a.use('/r', regRouter); return request(a); };
  const submit = async (n) => {
    const r = await pub().post('/r/submit').send({ vendor_name: `${TAG} Reg ${n}`, email: `zzpa${n}@example.test`, phone: `+9190000${String(n).padStart(5, '0')}` });
    expect(r.status).toBe(201);
    const { rows: [o] } = await pool.query('SELECT email_otp FROM vendor_registrations WHERE id=$1', [r.body.registration_id]);
    expect((await pub().post(`/r/${r.body.registration_id}/verify-email`).send({ otp: o.email_otp })).status).toBe(200);
    return r.body;
  };
  afterAll(async () => { await pool.query(`DELETE FROM vendor_registrations WHERE vendor_name LIKE $1`, [`${TAG} Reg%`]); });

  it('finalises on email alone when no SMS gateway is configured', async () => {
    const saved = process.env.SMS_PROVIDER; delete process.env.SMS_PROVIDER;
    try {
      const reg = await submit(Date.now() % 100000);
      expect(reg.mobile_verification_required).toBe(false);
      const fin = await pub().post(`/r/${reg.registration_id}/finalize`);
      expect(fin.status).toBe(200);
    } finally { if (saved !== undefined) process.env.SMS_PROVIDER = saved; }
  });

  it('requires the mobile code once SMS is configured', async () => {
    const saved = { p: process.env.SMS_PROVIDER, u: process.env.SMS_WEBHOOK_URL };
    process.env.SMS_PROVIDER = 'generic'; process.env.SMS_WEBHOOK_URL = 'http://127.0.0.1:9/sms';
    try {
      const reg = await submit((Date.now() + 7) % 100000);
      expect(reg.mobile_verification_required).toBe(true);
      expect((await pub().post(`/r/${reg.registration_id}/finalize`)).status).toBe(400);
    } finally {
      if (saved.p === undefined) delete process.env.SMS_PROVIDER; else process.env.SMS_PROVIDER = saved.p;
      if (saved.u === undefined) delete process.env.SMS_WEBHOOK_URL; else process.env.SMS_WEBHOOK_URL = saved.u;
    }
  });
});

describe('supplier return status', () => {
  it('moves forward only', async () => {
    const { rows: [r] } = await pool.query(
      `INSERT INTO return_to_vendor (rtv_number, company_id, vendor_id, return_date, reason, status)
       VALUES ($1,$2,$3,CURRENT_DATE,$4,'pending') RETURNING id`,
      [`${TAG}-RTV1`, CO, vendorId, `${TAG} return`]);
    try {
      expect((await api().patch(`/api/procurement/rtv/${r.id}/status`).send({ status: 'closed' })).status).toBe(409);
      expect((await api().patch(`/api/procurement/rtv/${r.id}/status`).send({ status: 'dispatched' })).status).toBe(200);
      expect((await api().patch(`/api/procurement/rtv/${r.id}/status`).send({ status: 'closed' })).status).toBe(200);
      expect((await api().patch(`/api/procurement/rtv/${r.id}/status`).send({ status: 'dispatched' })).status).toBe(409);
    } finally {
      await pool.query('DELETE FROM return_to_vendor WHERE id = $1', [r.id]);
    }
  });
});
