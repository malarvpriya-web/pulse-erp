/**
 * Rate contracts (10 Dec 26) — mounted at /procurement/rate-contracts.
 *
 *   GET    /                list, with filters (vendor_id, item_id, status, validity, q) + usage
 *   GET    /lookup          active, in-date contracts for a vendor and items (PO form)
 *   GET    /:id             one contract + the order lines that used it
 *   POST   /                create (draft)
 *   PUT    /:id             edit — draft: everything; active: validity end, cap, terms, notes only
 *   PATCH  /:id/approve     draft → active (approve permission; maker ≠ checker)
 *   PATCH  /:id/cancel      → cancelled (existing orders keep their price)
 *
 * Price, vendor and item are frozen once a contract is active: orders were
 * priced from it, so changing them would rewrite history. Raise a new one.
 */
import express from 'express';
import pool from '../../shared/db.js';
import { logAudit } from '../../../services/AuditService.js';
import { companyOf } from '../../../shared/scope.js';
import { requireProcurement } from '../procurement.authz.js';
import { contractUsage } from '../services/rateContract.service.js';

const router = express.Router();
const cid = req => companyOf(req);
const uid = req => req.user?.userId ?? req.user?.id ?? null;

const SELECT = `
  SELECT rc.*, v.vendor_name, i.item_code, i.item_name, i.unit_of_measure,
         CASE WHEN rc.status = 'active' AND CURRENT_DATE > rc.valid_to THEN 'expired'
              WHEN rc.status = 'active' AND CURRENT_DATE < rc.valid_from THEN 'scheduled'
              ELSE rc.status END AS effective_status
    FROM rate_contracts rc
    LEFT JOIN vendors v ON v.id = rc.vendor_id
    LEFT JOIN inventory_items i ON i.id = rc.item_id`;

function validate(b, { partial = false } = {}) {
  const errs = [];
  const need = (k, label) => { if (!partial && (b[k] === undefined || b[k] === null || b[k] === '')) errs.push(`${label} is required.`); };
  need('vendor_id', 'Vendor'); need('item_id', 'Item'); need('rate', 'Rate'); need('valid_from', 'Valid from'); need('valid_to', 'Valid to');
  if (b.rate !== undefined && b.rate !== '' && !(Number(b.rate) > 0)) errs.push('Rate must be above zero.');
  if (b.tax_rate !== undefined && b.tax_rate !== '' && (Number(b.tax_rate) < 0 || Number(b.tax_rate) > 28)) errs.push('GST must be 0–28%.');
  if (b.max_qty !== undefined && b.max_qty !== '' && b.max_qty !== null && !(Number(b.max_qty) > 0)) errs.push('Quantity cap must be above zero (or blank for no cap).');
  if (b.valid_from && b.valid_to && String(b.valid_to) < String(b.valid_from)) errs.push('Valid to cannot be before valid from.');
  return errs;
}
const nz = v => (v === '' || v === undefined ? null : v);
// pg may hand a DATE back as a string or a Date depending on the parser in use.
const day = v => (v instanceof Date
  ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
  : String(v || '').slice(0, 10));

async function withUsage(rows) {
  const used = await contractUsage(pool, rows.map(r => r.id));
  return rows.map(r => {
    const ordered = used[r.id] || 0;
    return { ...r, ordered_qty: ordered, remaining_qty: r.max_qty != null ? Math.max(0, Number(r.max_qty) - ordered) : null };
  });
}

router.get('/', requireProcurement('view'), async (req, res) => {
  try {
    const { vendor_id, item_id, status, q } = req.query;
    const params = [cid(req) ?? null];
    const where = ['rc.deleted_at IS NULL', '($1::int IS NULL OR rc.company_id = $1)'];
    if (vendor_id) { params.push(Number(vendor_id)); where.push(`rc.vendor_id = $${params.length}`); }
    if (item_id) { params.push(Number(item_id)); where.push(`rc.item_id = $${params.length}`); }
    if (q) { params.push(`%${q}%`); where.push(`(rc.contract_number ILIKE $${params.length} OR v.vendor_name ILIKE $${params.length} OR i.item_name ILIKE $${params.length} OR i.item_code ILIKE $${params.length})`); }
    let rows = (await pool.query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY rc.valid_to DESC, rc.id DESC`, params)).rows;
    if (status) rows = rows.filter(r => r.effective_status === status);
    res.json(await withUsage(rows));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/lookup', requireProcurement('view'), async (req, res) => {
  try {
    const vendorId = Number(req.query.vendor_id);
    if (!vendorId) return res.json([]);
    const itemIds = String(req.query.item_ids || '').split(',').map(Number).filter(Boolean);
    const { rows } = await pool.query(`${SELECT}
      WHERE rc.deleted_at IS NULL AND rc.status = 'active' AND rc.vendor_id = $1
        AND CURRENT_DATE BETWEEN rc.valid_from AND rc.valid_to
        AND ($2::int IS NULL OR rc.company_id = $2)
        AND (cardinality($3::int[]) = 0 OR rc.item_id = ANY($3::int[]))
      ORDER BY rc.rate ASC`, [vendorId, cid(req) ?? null, itemIds]);
    res.json(await withUsage(rows));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id', requireProcurement('view'), async (req, res) => {
  try {
    const { rows: [rc] } = await pool.query(`${SELECT} WHERE rc.id = $1 AND rc.deleted_at IS NULL AND ($2::int IS NULL OR rc.company_id = $2)`, [req.params.id, cid(req) ?? null]);
    if (!rc) return res.status(404).json({ error: 'Rate contract not found' });
    const { rows: orders } = await pool.query(`
      SELECT po.id AS po_id, po.po_number, po.status, po.order_date, poi.quantity, poi.rate
        FROM purchase_order_items poi JOIN purchase_orders po ON po.id = poi.po_id AND po.deleted_at IS NULL
       WHERE poi.rate_contract_id = $1 ORDER BY po.order_date DESC NULLS LAST`, [rc.id]);
    const [withU] = await withUsage([rc]);
    res.json({ ...withU, orders });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/', requireProcurement('add'), async (req, res) => {
  try {
    const b = req.body || {};
    const errs = validate(b);
    if (errs.length) return res.status(400).json({ error: errs.join(' ') });
    const companyId = cid(req) ?? null;
    const { rows: [v] } = await pool.query(`SELECT id FROM vendors WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, [b.vendor_id, companyId]);
    if (!v) return res.status(404).json({ error: 'Vendor not found.' });
    const { rows: [it] } = await pool.query(`SELECT id FROM inventory_items WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`, [b.item_id, companyId]);
    if (!it) return res.status(404).json({ error: 'Item not found.' });
    const year = new Date().getFullYear();
    const { rows: [n] } = await pool.query(
      `SELECT COUNT(*)::int + 1 AS n FROM rate_contracts WHERE ($1::int IS NULL OR company_id=$1) AND contract_number LIKE $2`, [companyId, `RC-${year}-%`]);
    const number = `RC-${year}-${String(n.n).padStart(3, '0')}`;
    const { rows: [rc] } = await pool.query(`
      INSERT INTO rate_contracts (company_id, contract_number, vendor_id, item_id, rate, tax_rate, currency, valid_from, valid_to,
                                  max_qty, min_order_qty, lead_time_days, payment_terms, notes, status, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7,'INR'),$8,$9,$10,$11,$12,$13,$14,'draft',$15) RETURNING id`,
    [companyId, number, b.vendor_id, b.item_id, b.rate, nz(b.tax_rate) ?? 18, nz(b.currency), b.valid_from, b.valid_to,
      nz(b.max_qty), nz(b.min_order_qty), nz(b.lead_time_days), nz(b.payment_terms), nz(b.notes), uid(req)]);
    logAudit({ userId: uid(req), module: 'procurement', recordId: rc.id, recordType: 'rate_contract', action: 'create', newData: b, req });
    const { rows: [out] } = await pool.query(`${SELECT} WHERE rc.id=$1`, [rc.id]);
    res.status(201).json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/:id', requireProcurement('edit'), async (req, res) => {
  try {
    const b = req.body || {};
    const companyId = cid(req) ?? null;
    const { rows: [old] } = await pool.query(`SELECT * FROM rate_contracts WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, [req.params.id, companyId]);
    if (!old) return res.status(404).json({ error: 'Rate contract not found' });
    if (old.status === 'cancelled') return res.status(409).json({ error: 'A cancelled contract cannot be edited.' });
    const merged = { ...old, ...b };
    merged.valid_from = day(merged.valid_from); merged.valid_to = day(merged.valid_to);
    const errs = validate(merged);
    if (errs.length) return res.status(400).json({ error: errs.join(' ') });
    if (old.status === 'active') {
      const norm = (k, v) => {
        if (v === null || v === undefined || v === '') return '';
        if (k === 'valid_from') return day(v);
        if (k === 'currency') return String(v).toUpperCase();
        return String(Number(v));
      };
      const frozen = ['vendor_id', 'item_id', 'rate', 'tax_rate', 'valid_from', 'currency']
        .filter(k => b[k] !== undefined && norm(k, b[k]) !== norm(k, old[k]));
      if (frozen.length) return res.status(409).json({ error: `An active contract's ${frozen.join(', ')} cannot change — orders were priced from it. Cancel it and raise a new one.`, code: 'CONTRACT_ACTIVE' });
      if (b.max_qty != null && b.max_qty !== '') {
        const used = (await contractUsage(pool, [old.id]))[old.id] || 0;
        if (Number(b.max_qty) < used) return res.status(409).json({ error: `${used} is already ordered against this contract; the cap cannot go below that.` });
      }
    } else if (b.vendor_id || b.item_id) {
      const { rows: [v] } = await pool.query(`SELECT id FROM vendors WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`, [merged.vendor_id, companyId]);
      const { rows: [it] } = await pool.query(`SELECT id FROM inventory_items WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`, [merged.item_id, companyId]);
      if (!v || !it) return res.status(404).json({ error: 'Vendor or item not found.' });
    }
    await pool.query(`
      UPDATE rate_contracts SET vendor_id=$2, item_id=$3, rate=$4, tax_rate=$5, currency=$6, valid_from=$7, valid_to=$8,
             max_qty=$9, min_order_qty=$10, lead_time_days=$11, payment_terms=$12, notes=$13, updated_at=NOW()
       WHERE id=$1`,
    [old.id, merged.vendor_id, merged.item_id, merged.rate, nz(merged.tax_rate) ?? 18, merged.currency || 'INR',
      merged.valid_from, merged.valid_to, nz(merged.max_qty), nz(merged.min_order_qty), nz(merged.lead_time_days),
      nz(merged.payment_terms), nz(merged.notes)]);
    logAudit({ userId: uid(req), module: 'procurement', recordId: old.id, recordType: 'rate_contract', action: 'update', oldData: old, newData: b, req });
    const { rows: [out] } = await pool.query(`${SELECT} WHERE rc.id=$1`, [old.id]);
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/:id/approve', requireProcurement('approve'), async (req, res) => {
  try {
    const companyId = cid(req) ?? null;
    const { rows: [old] } = await pool.query(`SELECT * FROM rate_contracts WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, [req.params.id, companyId]);
    if (!old) return res.status(404).json({ error: 'Rate contract not found' });
    if (old.status !== 'draft') return res.status(409).json({ error: `Only a draft contract can be approved — this one is ${old.status}.` });
    if (old.created_by && Number(old.created_by) === Number(uid(req)) && !(req.user?.roles || []).includes('super_admin')) {
      return res.status(403).json({ error: 'You raised this contract, so someone else has to approve it.', code: 'SELF_APPROVAL' });
    }
    const { rows: [clash] } = await pool.query(`
      SELECT contract_number FROM rate_contracts
       WHERE id <> $1 AND deleted_at IS NULL AND status='active' AND vendor_id=$2 AND item_id=$3
         AND daterange(valid_from, valid_to, '[]') && daterange($4::date, $5::date, '[]') LIMIT 1`,
    [old.id, old.vendor_id, old.item_id, old.valid_from, old.valid_to]);
    if (clash) return res.status(409).json({ error: `Active contract ${clash.contract_number} already covers this vendor and item for overlapping dates. Cancel it or change the dates.`, code: 'CONTRACT_OVERLAP' });
    await pool.query(`UPDATE rate_contracts SET status='active', approved_by=$2, approved_at=NOW(), updated_at=NOW() WHERE id=$1`, [old.id, uid(req)]);
    logAudit({ userId: uid(req), module: 'procurement', recordId: old.id, recordType: 'rate_contract', action: 'approve', req });
    const { rows: [out] } = await pool.query(`${SELECT} WHERE rc.id=$1`, [old.id]);
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/:id/cancel', requireProcurement('approve'), async (req, res) => {
  try {
    const companyId = cid(req) ?? null;
    const { rows: [old] } = await pool.query(`SELECT * FROM rate_contracts WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, [req.params.id, companyId]);
    if (!old) return res.status(404).json({ error: 'Rate contract not found' });
    if (old.status === 'cancelled') return res.json(old);
    await pool.query(`UPDATE rate_contracts SET status='cancelled', notes=CONCAT_WS(E'\n', notes, $2::text), updated_at=NOW() WHERE id=$1`,
      [old.id, req.body?.reason ? `Cancelled: ${req.body.reason}` : null]);
    logAudit({ userId: uid(req), module: 'procurement', recordId: old.id, recordType: 'rate_contract', action: 'cancel', newData: { reason: req.body?.reason }, req });
    const { rows: [out] } = await pool.query(`${SELECT} WHERE rc.id=$1`, [old.id]);
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

export default router;
