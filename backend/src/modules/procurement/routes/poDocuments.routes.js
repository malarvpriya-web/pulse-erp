/**
 * Purchase order documents and amendments (10 Dec 26).
 *
 *   GET  /purchase-orders/:id/pdf                 preview / print / download (?download=1)
 *   POST /purchase-orders/:id/email               send the current PO PDF to the vendor again
 *   POST /purchase-orders/:id/amend               change an issued order (new revision)
 *   GET  /purchase-orders/:id/revisions           revision history (who, when, why, what)
 *   GET  /purchase-orders/:id/revisions/:rev/pdf  the order exactly as it stood before revision :rev
 *
 * WHY AMEND EXISTS. Only a draft order could be edited; once approved, the
 * only way to change a quantity, price or date was to cancel and re-raise —
 * impossible once anything had been received (cancel is refused then), and it
 * broke the vendor's reference. An amendment changes the issued order in place,
 * keeps the PO number, bumps revision_no and stores a full snapshot of what it
 * replaced.
 *
 * RULES
 *   • approved / sent / partial orders only (a draft is simply edited; a fully
 *     received, invoiced, closed or cancelled order is history).
 *   • needs the procurement APPROVE permission and an approval limit that covers
 *     the NEW total — an amendment is a fresh commitment of company money.
 *   • a line already received cannot drop below its received quantity, nor be
 *     removed, nor change item. Reducing every line to what was received
 *     short-closes the order (status → received).
 *   • a reason is mandatory and goes on the printed revision and in history.
 *   • the AVL gate and rate contracts apply exactly as on create/edit.
 */
import express from 'express';
import pool from '../../shared/db.js';
import poRepo from '../repositories/purchaseOrder.repository.js';
import { lineCharges, syncPoHeaderFreight } from '../services/poLineCharges.js';
import { logAudit } from '../../../services/AuditService.js';
import { companyOf } from '../../../shared/scope.js';
import { requireProcurement, assertCanDecideAmount } from '../procurement.authz.js';
import { getProcSettings } from '../services/procurementSettings.service.js';
import { assertAvl } from '../services/avlGate.service.js';
import { applyRateContracts, RateContractError } from '../services/rateContract.service.js';
import { buildPurchaseOrderPdf } from '../../../utils/purchaseOrderPdf.js';
import { sendPurchaseOrderToVendor, isEmailConfigured } from '../../../utils/mailer.js';

const router = express.Router();
const cid = req => companyOf(req);
const uid = req => req.user?.userId ?? req.user?.id ?? null;

const AMENDABLE = new Set(['approved', 'sent', 'partial']);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = (d) => {
  if (!d) return null;
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return null;
  return `${String(x.getDate()).padStart(2, '0')} ${MON[x.getMonth()]} ${String(x.getFullYear()).slice(-2)}`;
};
const num = v => Number(v || 0);
const round2 = n => Number(Number(n).toFixed(2));

async function companyInfo(companyId) {
  if (!companyId) return {};
  const { rows: [c] } = await pool.query(
    `SELECT name, address, city, state, pincode, gstin, phone, email FROM companies WHERE id = $1`, [companyId]);
  if (!c) return {};
  const addr = [c.address, c.city, c.state, c.pincode].filter(Boolean).join(', ');
  const extra = [c.gstin ? `GSTIN ${c.gstin}` : null, c.phone, c.email].filter(Boolean).join(' | ');
  return { companyName: c.name, companyAddress: [addr, extra].filter(Boolean).join('\n') || null };
}

async function vendorInfo(vendorId) {
  if (!vendorId) return {};
  const { rows: [v] } = await pool.query(
    `SELECT vendor_name, address, city, state, gstin, contact_person, phone, email FROM vendors WHERE id = $1`, [vendorId]);
  if (!v) return {};
  return {
    vendorAddress: [v.address, v.city, v.state].filter(Boolean).join(', ') || null,
    vendorGstin: v.gstin || null,
    vendorContact: [v.contact_person, v.phone, v.email].filter(Boolean).join(' | ') || null,
  };
}

/** Render a PO (live, or a stored snapshot) to a PDF buffer. */
async function renderPo(po, items, { amendmentNote = null } = {}) {
  const [co, ve] = await Promise.all([companyInfo(po.company_id), vendorInfo(po.supplier_id)]);
  return buildPurchaseOrderPdf({
    ...co, ...ve,
    poNumber: po.po_number,
    poDate: fmtDate(po.order_date || po.created_at),
    vendorName: po.supplier_name || po.vendor_name,
    items,
    subtotal: num(po.subtotal), taxAmount: num(po.tax_amount), totalAmount: num(po.total_amount),
    expectedDeliveryDate: fmtDate(po.expected_delivery_date),
    termsConditions: po.terms_conditions,
    notes: po.notes,
    revisionNo: po.revision_no || 0,
    status: po.status,
    amendmentNote,
  });
}

async function latestReason(poId) {
  const { rows: [r] } = await pool.query(
    `SELECT revision_no, reason, created_at FROM purchase_order_revisions WHERE po_id=$1 ORDER BY revision_no DESC LIMIT 1`, [poId]);
  return r ? `Amendment ${r.revision_no} (${fmtDate(r.created_at)}): ${r.reason}` : null;
}

function sendPdf(res, buf, name, download) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${name.replace(/[^\w.-]+/g, '_')}.pdf"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(buf);
}

// ── GET /purchase-orders/:id/pdf ─────────────────────────────────────────────
router.get('/purchase-orders/:id/pdf', requireProcurement('view'), async (req, res) => {
  try {
    const po = await poRepo.findById(req.params.id, cid(req));
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    const items = await poRepo.getItems(po.id, cid(req));
    const buf = await renderPo(po, items, { amendmentNote: po.revision_no ? await latestReason(po.id) : null });
    sendPdf(res, buf, `PO_${po.po_number}${po.revision_no ? `_R${po.revision_no}` : ''}`, req.query.download === '1');
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── POST /purchase-orders/:id/email ──────────────────────────────────────────
router.post('/purchase-orders/:id/email', requireProcurement('edit'), async (req, res) => {
  try {
    const po = await poRepo.findById(req.params.id, cid(req));
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    if (!['approved', 'sent', 'partial', 'received'].includes(po.status)) {
      return res.status(409).json({ error: `Only an approved order can be sent to the vendor — this one is ${po.status}.`, code: 'PO_NOT_ISSUED' });
    }
    const to = (req.body?.to || po.supplier_email || '').trim();
    if (!to) return res.status(422).json({ error: 'The vendor has no e-mail address. Add one in Vendor Center → Master, or type an address.', code: 'NO_VENDOR_EMAIL' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ error: 'That e-mail address is not valid.' });
    if (!(await isEmailConfigured(cid(req)))) {
      return res.status(503).json({ error: 'Company e-mail (SMTP) is not set up yet, so nothing was sent. Download the PDF and send it yourself, or set up SMTP in Settings.', code: 'SMTP_NOT_CONFIGURED' });
    }
    const items = await poRepo.getItems(po.id, cid(req));
    const pdf = await renderPo(po, items, { amendmentNote: po.revision_no ? await latestReason(po.id) : null });
    const out = await sendPurchaseOrderToVendor(to, {
      poNumber: po.po_number, vendorName: po.supplier_name, items, totalAmount: po.total_amount,
      expectedDeliveryDate: fmtDate(po.expected_delivery_date), termsConditions: po.terms_conditions,
      companyId: cid(req), pdf,
      headline: po.revision_no ? `Amended (Revision ${po.revision_no})` : 'Copy',
    });
    if (!out?.sent) return res.status(503).json({ error: 'The e-mail could not be sent.' });
    logAudit({ userId: uid(req), module: 'procurement', recordId: po.id, recordType: 'purchase_order', action: 'email_vendor', newData: { to, revision_no: po.revision_no }, req });
    res.json({ sent: true, to });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /purchase-orders/:id/revisions ──────────────────────────────────────
router.get('/purchase-orders/:id/revisions', requireProcurement('view'), async (req, res) => {
  try {
    const po = await poRepo.findById(req.params.id, cid(req));
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    const { rows } = await pool.query(
      `SELECT id, revision_no, reason, changes, amended_by_name, created_at,
              (snapshot->'header'->>'total_amount')::numeric AS previous_total
         FROM purchase_order_revisions WHERE po_id=$1 ORDER BY revision_no DESC`, [po.id]);
    res.json({ current_revision: po.revision_no || 0, revisions: rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /purchase-orders/:id/revisions/:rev/pdf ─────────────────────────────
router.get('/purchase-orders/:id/revisions/:rev/pdf', requireProcurement('view'), async (req, res) => {
  try {
    const po = await poRepo.findById(req.params.id, cid(req));
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    const { rows: [r] } = await pool.query(
      `SELECT snapshot, revision_no FROM purchase_order_revisions WHERE po_id=$1 AND revision_no=$2`, [po.id, parseInt(req.params.rev, 10)]);
    if (!r) return res.status(404).json({ error: 'Revision not found' });
    const head = { ...r.snapshot.header, company_id: po.company_id, supplier_name: r.snapshot.header.supplier_name || po.supplier_name };
    const buf = await renderPo(head, r.snapshot.items || [],
      { amendmentNote: `SUPERSEDED - this is the order as it stood before amendment ${r.revision_no}.` });
    sendPdf(res, buf, `PO_${po.po_number}_before_R${r.revision_no}`, req.query.download === '1');
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── POST /purchase-orders/:id/amend ─────────────────────────────────────────
router.post('/purchase-orders/:id/amend', requireProcurement('approve'), async (req, res) => {
  const b = req.body || {};
  const companyId = cid(req);
  const reason = String(b.reason || '').trim();
  if (reason.length < 5) return res.status(400).json({ error: 'Give the reason for the amendment (at least a few words) — it goes on the revised order.', code: 'REASON_REQUIRED' });
  const rawLines = Array.isArray(b.items) ? b.items : null;
  if (!rawLines || !rawLines.length) return res.status(400).json({ error: 'An order needs at least one line.' });

  let lines;
  try { lines = rawLines.map(raw => {
    const quantity = parseFloat(raw.quantity ?? 0) || 0;
    const rate = parseFloat(raw.rate ?? 0) || 0;
    const taxRate = parseFloat(raw.tax_rate ?? 0) || 0;
    const taxable = quantity * rate; const tax = taxable * taxRate / 100;
    return {
      id: raw.id ? parseInt(raw.id, 10) : null,
      item_id: raw.item_id ? parseInt(raw.item_id, 10) : null,
      rate_contract_id: raw.rate_contract_id ? parseInt(raw.rate_contract_id, 10) : null,
      quantity, rate, tax_rate: taxRate, taxable,
      tax_amount: round2(tax), total_amount: round2(taxable + tax),
      // Freight / ordering charges for this component (14 Dec 26) — TCO cost
      // records, outside the goods total.
      ...lineCharges(raw),
    };
  }); } catch (e) {
    if (e.code === 'BAD_LINE_CHARGE') return res.status(400).json({ error: e.message, code: e.code });
    throw e;
  }
  if (lines.some(l => !l.item_id)) return res.status(400).json({ error: 'Every line must reference a component.' });
  if (lines.some(l => l.quantity <= 0)) return res.status(400).json({ error: 'Every line needs a quantity above zero. To drop an unreceived line, remove it.' });
  if (lines.some(l => l.rate < 0 || l.tax_rate < 0 || l.tax_rate > 28)) return res.status(400).json({ error: 'Rate cannot be negative and GST must be 0–28%.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM purchase_orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    const old = await poRepo.findById(req.params.id, companyId, client);
    if (!old) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Purchase order not found' }); }
    if (old.status === 'draft') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This order is still a draft — use Edit, no amendment needed.', code: 'PO_IS_DRAFT' }); }
    if (!AMENDABLE.has(old.status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `A ${old.status} order cannot be amended. Raise a new order instead.`, code: 'PO_NOT_AMENDABLE' });
    }
    const oldItems = await poRepo.getItems(old.id, companyId, client);
    const oldById = Object.fromEntries(oldItems.map(i => [i.id, i]));

    // Lines that name an id must be lines of THIS order.
    for (const l of lines) {
      if (l.id && !oldById[l.id]) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'A line does not belong to this order.' }); }
    }
    // Received quantities are facts; the amendment cannot undo them.
    const keep = new Set(lines.filter(l => l.id).map(l => l.id));
    for (const o of oldItems) {
      const rec = Math.max(num(o.received_quantity), num(o.received_qty));
      const nl = lines.find(l => l.id === o.id);
      if (!nl) {
        if (rec > 0) { await client.query('ROLLBACK'); return res.status(409).json({ error: `${o.item_name || 'A line'} has ${rec} received — it cannot be removed. Reduce it to ${rec} to close it short.`, code: 'LINE_RECEIVED' }); }
        continue;
      }
      if (rec > 0 && nl.item_id !== o.item_id) { await client.query('ROLLBACK'); return res.status(409).json({ error: `${o.item_name || 'A line'} has goods received — its item cannot be changed.`, code: 'LINE_RECEIVED' }); }
      if (nl.quantity < rec) { await client.query('ROLLBACK'); return res.status(409).json({ error: `${o.item_name || 'A line'}: ${rec} already received, so the quantity cannot go below ${rec}.`, code: 'BELOW_RECEIVED' }); }
    }

    const { rows: badItem } = await client.query(
      `SELECT x FROM unnest($1::int[]) x WHERE NOT EXISTS (SELECT 1 FROM inventory_items i WHERE i.id = x AND ($2::int IS NULL OR i.company_id = $2))`,
      [lines.map(l => l.item_id), companyId]);
    if (badItem.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'A line references an item that does not exist.' }); }

    const settings = await getProcSettings(companyId);
    const avl = await assertAvl(client, { companyId, vendorId: old.supplier_id, itemIds: lines.map(l => l.item_id), enforce: settings.enforce_avl });
    if (avl) { await client.query('ROLLBACK'); return res.status(avl.status).json(avl.body); }
    await applyRateContracts(client, { companyId, vendorId: old.supplier_id, lines, orderDate: old.order_date, excludePoId: old.id });

    const subtotal = round2(lines.reduce((s, l) => s + l.taxable, 0));
    const taxTotal = round2(lines.reduce((s, l) => s + l.tax_amount, 0));
    const total = round2(subtotal + taxTotal);
    const decide = assertCanDecideAmount(req, total, settings, 'approve');
    if (decide) { await client.query('ROLLBACK'); return res.status(decide.status).json(decide.body); }

    // ── What changed (kept with the revision, shown in history) ──────────────
    const changes = [];
    for (const o of oldItems) {
      const nl = lines.find(l => l.id === o.id);
      const label = o.item_name || o.item_code || `Line ${o.id}`;
      if (!nl) { changes.push(`Removed ${label}`); continue; }
      if (num(o.quantity) !== nl.quantity) changes.push(`${label}: qty ${num(o.quantity)} → ${nl.quantity}`);
      if (num(o.rate) !== nl.rate) changes.push(`${label}: rate ${num(o.rate)} → ${nl.rate}`);
      if (num(o.tax_rate) !== nl.tax_rate) changes.push(`${label}: GST ${num(o.tax_rate)}% → ${nl.tax_rate}%`);
      if (nl.charges_given) {
        const was = (v) => (v == null ? 'blank' : String(num(v)));
        if (was(o.freight_amount) !== was(nl.freight_amount)) changes.push(`${label}: freight ${was(o.freight_amount)} → ${was(nl.freight_amount)}`);
        if (was(o.ordering_charges) !== was(nl.ordering_charges)) changes.push(`${label}: ordering charges ${was(o.ordering_charges)} → ${was(nl.ordering_charges)}`);
      }
    }
    const newNames = {};
    const added = lines.filter(l => !l.id);
    if (added.length) {
      const { rows } = await client.query(`SELECT id, item_name FROM inventory_items WHERE id = ANY($1::int[])`, [added.map(l => l.item_id)]);
      rows.forEach(r => { newNames[r.id] = r.item_name; });
      added.forEach(l => changes.push(`Added ${newNames[l.item_id] || `item ${l.item_id}`} × ${l.quantity}`));
    }
    const newExpected = b.expected_delivery_date === undefined ? old.expected_delivery_date : (b.expected_delivery_date || null);
    const dOld = old.expected_delivery_date ? new Date(old.expected_delivery_date).toISOString().slice(0, 10) : null;
    const dNew = newExpected ? new Date(newExpected).toISOString().slice(0, 10) : null;
    if (dOld !== dNew) changes.push(`Delivery date ${fmtDate(dOld) || '—'} → ${fmtDate(dNew) || '—'}`);
    const newTerms = b.terms_conditions === undefined ? old.terms_conditions : b.terms_conditions;
    if ((newTerms || '') !== (old.terms_conditions || '')) changes.push('Terms changed');
    const newNotes = b.notes === undefined ? old.notes : b.notes;
    if ((newNotes || '') !== (old.notes || '')) changes.push('Notes changed');
    if (!changes.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Nothing was changed.', code: 'NO_CHANGE' }); }
    if (round2(num(old.total_amount)) !== round2(num(total))) changes.push(`Total ${round2(num(old.total_amount))} → ${total}`);

    // ── Snapshot, then apply in place (GRN lines point at these ids) ─────────
    const revisionNo = (old.revision_no || 0) + 1;
    const { rows: [me] } = await client.query(
      `SELECT COALESCE(NULLIF(TRIM(COALESCE(e.first_name,'')||' '||COALESCE(e.last_name,'')),''), u.email) AS name
         FROM users u LEFT JOIN employees e ON e.id = u.employee_id WHERE u.id = $1`, [uid(req)]);
    await client.query(
      `INSERT INTO purchase_order_revisions (po_id, company_id, revision_no, snapshot, changes, reason, amended_by, amended_by_name)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8)`,
      [old.id, old.company_id, revisionNo, JSON.stringify({ header: old, items: oldItems }), JSON.stringify(changes), reason, uid(req), me?.name || null]);

    for (const o of oldItems) if (!keep.has(o.id)) await client.query('DELETE FROM purchase_order_items WHERE id=$1', [o.id]);
    for (const l of lines) {
      if (l.id) {
        await client.query(
          `UPDATE purchase_order_items SET item_id=$2, quantity=$3::numeric, rate=$4::numeric, tax_rate=$5::numeric,
                  tax_amount=$6::numeric, total_amount=$7::numeric, rate_contract_id=$8,
                  freight_amount   = CASE WHEN $9::boolean THEN $10::numeric ELSE freight_amount END,
                  ordering_charges = CASE WHEN $9::boolean THEN $11::numeric ELSE ordering_charges END
            WHERE id=$1`,
          [l.id, l.item_id, l.quantity, l.rate, l.tax_rate, l.tax_amount, l.total_amount, l.rate_contract_id,
           l.charges_given, l.freight_amount, l.ordering_charges]);
      } else {
        await poRepo.createItem(client, { po_id: old.id, item_id: l.item_id, quantity: l.quantity, rate: l.rate, tax_rate: l.tax_rate, tax_amount: l.tax_amount, total_amount: l.total_amount, rate_contract_id: l.rate_contract_id, warranty_months: l.warranty_months,
                                       freight_amount: l.freight_amount, ordering_charges: l.ordering_charges });
      }
    }
    await syncPoHeaderFreight(client, old.id);
    // Short-close: every line now equals what was received.
    const { rows: [left] } = await client.query(
      `SELECT COUNT(*) FILTER (WHERE quantity > GREATEST(COALESCE(received_quantity,0), COALESCE(received_qty,0)))::int AS open,
              COUNT(*) FILTER (WHERE GREATEST(COALESCE(received_quantity,0), COALESCE(received_qty,0)) > 0)::int AS got
         FROM purchase_order_items WHERE po_id=$1`, [old.id]);
    const newStatus = (left.open === 0 && left.got > 0) ? 'received' : old.status;
    const rate = parseFloat(old.exchange_rate) > 0 ? parseFloat(old.exchange_rate) : 1;
    await client.query(
      `UPDATE purchase_orders SET subtotal=$2::numeric, tax_amount=$3::numeric, total_amount=$4::numeric,
              total_amount_inr=$4::numeric * $5::numeric, expected_delivery_date=$6::date,
              terms_conditions=$7, notes=$8, revision_no=$9, last_amended_at=NOW(), status=$10, updated_at=NOW()
        WHERE id=$1`,
      [old.id, subtotal, taxTotal, total, rate, newExpected, newTerms, newNotes, revisionNo, newStatus]);
    await client.query('COMMIT');

    const updated = await poRepo.findById(old.id, companyId);
    updated.items = await poRepo.getItems(old.id, companyId);
    logAudit({ userId: uid(req), module: 'procurement', recordId: old.id, recordType: 'purchase_order', action: 'amend', oldData: old, newData: { revision_no: revisionNo, reason, changes }, req });

    // Tell the vendor (best-effort; the amendment is already committed).
    let emailed = false;
    if (b.email_vendor !== false && updated.supplier_email && (await isEmailConfigured(companyId))) {
      try {
        const pdf = await renderPo(updated, updated.items, { amendmentNote: `Amendment ${revisionNo}: ${reason}` });
        const out = await sendPurchaseOrderToVendor(updated.supplier_email, {
          poNumber: updated.po_number, vendorName: updated.supplier_name, items: updated.items,
          totalAmount: updated.total_amount, expectedDeliveryDate: fmtDate(updated.expected_delivery_date),
          termsConditions: updated.terms_conditions, companyId, pdf, headline: `Amended (Revision ${revisionNo})`,
        });
        emailed = !!out?.sent;
      } catch (e) { console.error('[procurement] amended PO email failed:', e.message); }
    }
    res.json({ ...updated, revision_no: revisionNo, changes, emailed });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof RateContractError) return res.status(err.status).json({ error: err.message, code: err.code });
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

export default router;
