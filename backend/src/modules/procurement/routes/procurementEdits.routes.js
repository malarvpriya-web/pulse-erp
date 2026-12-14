/**
 * Edit routes the 10 Dec 26 audit found missing — records that could be
 * created but never corrected. Mounted at /procurement.
 *
 *   PUT   /rfqs/:id            draft RFQ: header + lines
 *   PATCH /rfqs/:id/cancel     draft / sent / responses received → cancelled (not once awarded)
 *   PUT   /savings/:id         initiative details (savingsRegister.updateInitiative)
 *   PUT   /rtv/:id             pending return: date, reason, notes (quantities moved stock — see below)
 *   PUT   /avl/:id             approved-vendor entry: validity, lead time, MOQ, approver, notes, preferred
 *   PUT   /price-history/:id   a manually recorded price (order-derived prices are facts of the order)
 *   DELETE /price-history/:id  same rule
 */
import express from 'express';
import pool from '../../shared/db.js';
import { logAudit } from '../../../services/AuditService.js';
import { companyOf } from '../../../shared/scope.js';
import { requireProcurement } from '../procurement.authz.js';
import { updateInitiative } from '../services/savingsRegister.service.js';

const router = express.Router();
const cid = req => companyOf(req);
const uid = req => req.user?.userId ?? req.user?.id ?? null;
const nz = v => (v === '' || v === undefined ? null : v);
const audit = (req, recordType, recordId, action, oldData, newData) =>
  logAudit({ userId: uid(req), module: 'procurement', recordId, recordType, action, oldData, newData, req });

// ── RFQ ──────────────────────────────────────────────────────────────────────
router.put('/rfqs/:id', requireProcurement('edit'), async (req, res) => {
  const b = req.body || {};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [old] } = await client.query(
      `SELECT * FROM rfqs WHERE id=$1 AND ($2::int IS NULL OR company_id=$2) FOR UPDATE`, [req.params.id, cid(req) ?? null]);
    if (!old) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'RFQ not found' }); }
    if (old.status !== 'draft') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Only a draft RFQ can be edited — this one is ${old.status.replace(/_/g, ' ')}. Vendors already have it.`, code: 'RFQ_NOT_EDITABLE' });
    }
    const items = Array.isArray(b.items) ? b.items : null;
    if (items) {
      if (!items.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'An RFQ needs at least one item.' }); }
      if (items.some(it => !String(it.item_name || '').trim() || !(Number(it.quantity) > 0))) {
        await client.query('ROLLBACK'); return res.status(400).json({ error: 'Every item needs a description and a quantity greater than 0.' });
      }
    }
    const first = items ? items[0] : null;
    const vendorIds = Array.isArray(b.vendor_ids) ? b.vendor_ids.map(Number).filter(Boolean) : null;
    const { rows: [rfq] } = await client.query(`
      UPDATE rfqs SET required_by = $2, objective = $3, category_id = $4,
             vendor_ids = COALESCE($5::jsonb, vendor_ids),
             item_description = COALESCE($6, item_description), quantity = COALESCE($7::numeric, quantity), unit = COALESCE($8, unit)
       WHERE id = $1 RETURNING *`,
    [old.id,
      b.required_by === undefined ? old.required_by : nz(b.required_by),
      b.objective === undefined ? old.objective : nz(b.objective),
      b.category_id === undefined ? old.category_id : nz(b.category_id),
      vendorIds ? JSON.stringify(vendorIds) : null,
      first ? String(first.item_name).trim() : null, first ? Number(first.quantity) : null, first ? (first.unit || 'Nos') : null]);
    let saved = null;
    if (items) {
      await client.query('DELETE FROM rfq_items WHERE rfq_id=$1', [old.id]);
      saved = [];
      for (const it of items) {
        const { rows: [r] } = await client.query(`
          INSERT INTO rfq_items (rfq_id, item_id, item_name, quantity, unit, required_date, remarks)
          VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [old.id, it.item_id || null, String(it.item_name).trim(), Number(it.quantity), it.unit || 'Nos',
          nz(it.required_date) || rfq.required_by || null, nz(it.remarks)]);
        saved.push(r);
      }
    }
    await client.query('COMMIT');
    audit(req, 'rfq', old.id, 'update', old, b);
    res.json({ ...rfq, ...(saved ? { items: saved } : {}) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

router.patch('/rfqs/:id/cancel', requireProcurement('edit'), async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Give a reason for cancelling the RFQ.' });
    const { rows: [old] } = await pool.query(
      `SELECT * FROM rfqs WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`, [req.params.id, cid(req) ?? null]);
    if (!old) return res.status(404).json({ error: 'RFQ not found' });
    if (old.status === 'cancelled') return res.json(old);
    if (old.status === 'closed') return res.status(409).json({ error: 'This RFQ is already awarded/closed and cannot be cancelled.' });
    const { rows: [out] } = await pool.query(
      `UPDATE rfqs SET status='cancelled', objective = CONCAT_WS(E'\n', NULLIF(objective,''), $2::text) WHERE id=$1 RETURNING *`,
      [old.id, `Cancelled: ${reason}`]);
    audit(req, 'rfq', old.id, 'cancel', old, { reason });
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Savings initiative ──────────────────────────────────────────────────────
router.put('/savings/:id', requireProcurement('edit'), async (req, res) => {
  try {
    const out = await updateInitiative({ companyId: cid(req), userId: uid(req), id: parseInt(req.params.id, 10), body: req.body });
    if (out.error) return res.status(out.status || 400).json({ error: out.error });
    res.json(out.initiative);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Supplier return (RTV) ───────────────────────────────────────────────────
// The goods left stock when the return was raised (grn.service createRTV), so
// the returned QUANTITIES are not edited here — that would move stock without
// a ledger entry. Date, reason and notes are paperwork and can be corrected
// while the return is still pending.
router.put('/rtv/:id', requireProcurement('edit', 'store_keeper'), async (req, res) => {
  try {
    const b = req.body || {};
    const { rows: [old] } = await pool.query(
      `SELECT * FROM return_to_vendor WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, [req.params.id, cid(req) ?? null]);
    if (!old) return res.status(404).json({ error: 'Return not found' });
    if (old.status !== 'pending') return res.status(409).json({ error: `A ${old.status} return cannot be edited — it has left for the supplier.` });
    if (b.reason !== undefined && !String(b.reason).trim()) return res.status(400).json({ error: 'A reason is required.' });
    if (b.return_date && b.return_date > new Date().toISOString().slice(0, 10)) return res.status(400).json({ error: 'The return date cannot be in the future.' });
    const { rows: [out] } = await pool.query(
      `UPDATE return_to_vendor SET return_date=COALESCE($2::date, return_date), reason=COALESCE($3, reason), notes=$4
        WHERE id=$1 RETURNING *`,
      [old.id, nz(b.return_date), b.reason === undefined ? null : String(b.reason).trim(), b.notes === undefined ? old.notes : nz(b.notes)]);
    audit(req, 'return_to_vendor', old.id, 'update', old, out);
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Approved vendor list entry ───────────────────────────────────────────────
router.put('/avl/:id', requireProcurement('edit', 'qc_manager'), async (req, res) => {
  try {
    const b = req.body || {};
    const { rows: [old] } = await pool.query(
      `SELECT * FROM approved_vendor_list WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`, [req.params.id, cid(req) ?? null]);
    if (!old) return res.status(404).json({ error: 'Entry not found' });
    const vf = b.valid_from === undefined ? old.valid_from : nz(b.valid_from);
    const vt = b.valid_to === undefined ? old.valid_to : nz(b.valid_to);
    if (vf && vt && String(vt).slice(0, 10) < String(vf).slice(0, 10)) return res.status(400).json({ error: 'Valid to cannot be before valid from.' });
    for (const k of ['lead_time_days', 'min_order_qty']) {
      if (b[k] !== undefined && b[k] !== '' && b[k] !== null && !(Number(b[k]) >= 0)) return res.status(400).json({ error: `${k.replace(/_/g, ' ')} cannot be negative.` });
    }
    const pick = k => (b[k] === undefined ? old[k] : nz(b[k]));
    const { rows: [out] } = await pool.query(
      `UPDATE approved_vendor_list SET approved_by_name=$2, valid_from=$3, valid_to=$4, lead_time_days=$5, min_order_qty=$6,
              notes=$7, is_preferred=$8, updated_at=NOW() WHERE id=$1 RETURNING *`,
      [old.id, pick('approved_by_name'), vf, vt, pick('lead_time_days'), pick('min_order_qty'), pick('notes'),
        b.is_preferred === undefined ? old.is_preferred : !!b.is_preferred]);
    // One preferred vendor per item.
    if (out.is_preferred) {
      await pool.query(`UPDATE approved_vendor_list SET is_preferred=false WHERE item_id=$1 AND id<>$2 AND company_id IS NOT DISTINCT FROM $3`,
        [out.item_id, out.id, out.company_id]);
    }
    audit(req, 'approved_vendor_list', old.id, 'update', old, out);
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Price history ───────────────────────────────────────────────────────────
const MANUAL = r => !r.reference_type || ['manual', 'quote', 'market'].includes(String(r.reference_type).toLowerCase());
async function ownedPrice(req) {
  const { rows: [r] } = await pool.query(
    `SELECT * FROM price_history WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`, [req.params.id, cid(req) ?? null]);
  return r;
}
router.put('/price-history/:id', requireProcurement('edit'), async (req, res) => {
  try {
    const b = req.body || {};
    const old = await ownedPrice(req);
    if (!old) return res.status(404).json({ error: 'Price record not found' });
    if (!MANUAL(old)) return res.status(409).json({ error: `This price came from ${old.reference_type} ${old.reference_number || ''} and is a fact of that document — correct the document instead.`.replace(/\s+—/, ' —'), code: 'PRICE_FROM_DOCUMENT' });
    if (b.unit_price !== undefined && !(Number(b.unit_price) > 0)) return res.status(400).json({ error: 'Unit price must be above zero.' });
    if (b.quantity !== undefined && b.quantity !== '' && b.quantity !== null && !(Number(b.quantity) > 0)) return res.status(400).json({ error: 'Quantity must be above zero.' });
    const pick = k => (b[k] === undefined ? old[k] : nz(b[k]));
    const { rows: [out] } = await pool.query(
      `UPDATE price_history SET vendor_id=$2, vendor_name_text=$3, unit_price=$4, quantity=$5, price_type=$6,
              reference_number=$7, notes=$8, price_date=$9 WHERE id=$1 RETURNING *`,
      [old.id, pick('vendor_id'), pick('vendor_name_text'), pick('unit_price'), pick('quantity'), pick('price_type') || 'purchase',
        pick('reference_number'), pick('notes'), pick('price_date') || old.price_date]);
    audit(req, 'price_history', old.id, 'update', old, out);
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
router.delete('/price-history/:id', requireProcurement('delete'), async (req, res) => {
  try {
    const old = await ownedPrice(req);
    if (!old) return res.status(404).json({ error: 'Price record not found' });
    if (!MANUAL(old)) return res.status(409).json({ error: 'This price came from a purchase document and cannot be deleted.', code: 'PRICE_FROM_DOCUMENT' });
    await pool.query('DELETE FROM price_history WHERE id=$1', [old.id]);
    audit(req, 'price_history', old.id, 'delete', old, null);
    res.json({ deleted: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

export default router;
