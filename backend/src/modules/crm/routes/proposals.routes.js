/**
 * proposals.routes.js — Technical (TP) and Commercial (CP) proposals.
 *
 *   Opportunity → Technical Proposal → Commercial Proposal → Quotation → SO
 *
 * 8 Dec 26 (owner: "make a screen for the proposals"). The API existed with no
 * screen; it is now CRM → Opportunities → Proposals. Fixed on the way:
 *   - numbers came from COUNT(*)+1 → reused after a delete and raced; now
 *     sequences seq_tp / seq_cp (TP-0001, CP-0001)
 *   - Revise copied `o.opportunity_name` (a column the proposal does not have)
 *     as the title → every revision had no title; now the title, and for a CP
 *     its lines, are carried
 *   - line items: no company or draft check, and the totals ignored the lines'
 *     tax; now ONE total rule (recalcCp) over cost heads + lines
 *   - edit / delete allowed after submit → draft only
 *   - submitter could approve their own proposal → maker ≠ checker; Reject
 *     added (with a reason)
 *   - the customer is taken from the opportunity when not given
 *   - Create quotation wrote the CRM account id into quotations.customer_id
 *     (which is the Finance party uuid), used its own QT-<year> numbering, and
 *     did not require approval; now: approved CPs only, once, Sales numbering,
 *     the customer's party, the campaign follows the deal.
 *
 * Mounts under /api/crm
 */
import express from 'express';
import pool from '../../shared/db.js';
import { requirePermission } from '../../../middlewares/auth.middleware.js';
import { logAudit } from '../../../services/AuditService.js';
import * as drive from '../../../services/googleDrive.service.js';
import { companyOf } from '../../../shared/scope.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { respondError } from '../../../shared/pgErrors.js';

const router = express.Router();

const cid = req => companyOf(req);
const uid = req => req.user?.userId ?? req.user?.id ?? null;
const empId = req => req.user?.employee_id ?? null;
const bad = (msg, code = 400) => Object.assign(new Error(msg), { statusCode: code });
const num = v => (v === '' || v == null ? 0 : Number(v) || 0);

export const PROPOSAL_STATUSES = ['draft', 'submitted', 'approved', 'rejected', 'revised'];

async function nextNo(kind, db = pool) {
  const { rows } = await db.query(`SELECT nextval($1)::int AS n`, [kind === 'TP' ? 'seq_tp' : 'seq_cp']);
  return `${kind}-${String(rows[0].n).padStart(4, '0')}`;
}

/** The opportunity (same company) and its customer. */
async function opportunityOf(db, companyId, opportunityId) {
  if (!opportunityId) return null;
  const { rows } = await db.query(
    `SELECT id, account_id, campaign_id, opportunity_name FROM opportunities
      WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
    [opportunityId, companyId]);
  if (!rows[0]) throw bad('Opportunity not found');
  return rows[0];
}
async function checkAccount(db, companyId, accountId) {
  if (!accountId) return null;
  const { rows } = await db.query(
    `SELECT id, name FROM accounts WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
    [accountId, companyId]);
  if (!rows[0]) throw bad('Customer not found');
  return rows[0];
}

async function load(table, id, companyId, db = pool) {
  const { rows } = await db.query(
    `SELECT * FROM ${table} WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
    [id, companyId]);
  if (!rows[0]) throw bad('Proposal not found', 404);
  return rows[0];
}

/** ONE total rule for a CP: cost heads + line amounts, contingency on top, tax on that. */
async function recalcCp(db, id) {
  const { rows: [cp] } = await db.query(`SELECT * FROM commercial_proposals WHERE id = $1`, [id]);
  const { rows: [li] } = await db.query(
    `SELECT COALESCE(SUM(amount), 0) AS net, COALESCE(SUM(amount * tax_pct / 100), 0) AS tax
       FROM commercial_proposal_items WHERE commercial_proposal_id = $1`, [id]);
  const heads = num(cp.equipment_cost) + num(cp.installation_cost) + num(cp.civil_cost)
              + num(cp.commissioning_cost) + num(cp.amc_cost);
  const k = 1 + num(cp.contingency_pct) / 100;
  const subtotal = (heads + num(li.net)) * k;
  const tax = heads * k * num(cp.tax_percentage) / 100 + num(li.tax) * k;
  const r2 = v => Math.round(v * 100) / 100;
  await db.query(
    `UPDATE commercial_proposals SET subtotal = $1, tax_amount = $2, total_amount = $3, updated_at = NOW() WHERE id = $4`,
    [r2(subtotal), r2(tax), r2(subtotal + tax), id]);
}

async function writeItems(db, id, items) {
  await db.query(`DELETE FROM commercial_proposal_items WHERE commercial_proposal_id = $1`, [id]);
  let line = 0;
  for (const it of items || []) {
    if (!String(it.description || '').trim()) continue;
    const qty = num(it.quantity) || 1, rate = num(it.rate), disc = Math.min(Math.max(num(it.discount_pct), 0), 100);
    const tax = it.tax_pct === '' || it.tax_pct == null ? 18 : num(it.tax_pct);
    if (qty < 0 || rate < 0) throw bad('Quantity and rate cannot be negative');
    await db.query(
      `INSERT INTO commercial_proposal_items
         (commercial_proposal_id, line_no, item_code, description, quantity, unit, rate, discount_pct, tax_pct, amount, hsn_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, ++line, it.item_code || null, String(it.description).trim(), qty, it.unit || 'nos', rate, disc, tax,
       Math.round(qty * rate * (1 - disc / 100) * 100) / 100, it.hsn_code || null]);
  }
}

const TP_SELECT = `
  SELECT tp.*, e.name AS prepared_by_name, ap.name AS approved_by_name,
         a.name AS customer_name, a.party_id, o.opportunity_name AS opportunity_title, o.stage AS opportunity_stage
    FROM technical_proposals tp
    LEFT JOIN employees     e  ON e.id  = tp.prepared_by
    LEFT JOIN users         au ON au.id = tp.approved_by
    LEFT JOIN employees     ap ON ap.id = au.employee_id
    LEFT JOIN accounts      a  ON a.id  = tp.account_id
    LEFT JOIN opportunities o  ON o.id  = tp.opportunity_id`;
const CP_SELECT = `
  SELECT cp.*, e.name AS prepared_by_name, ap.name AS approved_by_name,
         a.name AS customer_name, a.party_id, o.opportunity_name AS opportunity_title, o.stage AS opportunity_stage,
         tp.proposal_number AS tech_proposal_number, q.quotation_number,
         (SELECT COUNT(*) FROM commercial_proposal_items i WHERE i.commercial_proposal_id = cp.id)::int AS item_count
    FROM commercial_proposals cp
    LEFT JOIN employees           e  ON e.id  = cp.prepared_by
    LEFT JOIN users               au ON au.id = cp.approved_by
    LEFT JOIN employees           ap ON ap.id = au.employee_id
    LEFT JOIN accounts            a  ON a.id  = cp.account_id
    LEFT JOIN opportunities       o  ON o.id  = cp.opportunity_id
    LEFT JOIN technical_proposals tp ON tp.id = cp.technical_proposal_id
    LEFT JOIN quotations          q  ON q.id  = cp.quotation_id`;

function listFilters(req, alias) {
  const where = [`${alias}.deleted_at IS NULL`, `($1::int IS NULL OR ${alias}.company_id = $1)`];
  const params = [cid(req)];
  const add = (sql, v) => { params.push(v); where.push(sql.split('?').join(`$${params.length}`)); };
  const q = req.query;
  if (q.opportunity_id) add(`${alias}.opportunity_id = ?::int`, q.opportunity_id);
  if (q.account_id)     add(`${alias}.account_id = ?::int`, q.account_id);
  if (q.status)         add(`${alias}.status = ?`, q.status);
  if (q.prepared_by)    add(`${alias}.prepared_by = ?::int`, q.prepared_by);
  if (q.from)           add(`${alias}.created_at >= ?::date`, q.from);
  if (q.to)             add(`${alias}.created_at < (?::date + INTERVAL '1 day')`, q.to);
  if (q.search)         add(`(${alias}.title ILIKE ? OR ${alias}.proposal_number ILIKE ? OR a.name ILIKE ? OR o.opportunity_name ILIKE ?)`, `%${q.search}%`);
  if (q.hide_revised === '1') where.push(`${alias}.status <> 'revised'`);
  return { where: where.join(' AND '), params };
}

async function uploadToDrive(kind, row, req) {
  if (!drive.isDriveConfigured() || !row.account_id) return;
  try {
    const { rows: [a] } = await pool.query(`SELECT name FROM accounts WHERE id = $1`, [row.account_id]);
    if (!a) return;
    const res = await drive.uploadJsonRecord({
      data: row,
      fileName: `${row.proposal_number}-${kind === 'TP' ? 'Technical' : 'Commercial'}-Proposal.json`,
      customerName: a.name,
      docType: kind === 'TP' ? drive.DOC_TYPES.TECHNICAL_PROPOSAL : drive.DOC_TYPES.COMMERCIAL_PROPOSAL,
      companyId: cid(req),
    });
    await pool.query(`UPDATE ${kind === 'TP' ? 'technical_proposals' : 'commercial_proposals'}
                         SET drive_file_id = $1, drive_link = $2 WHERE id = $3`, [res.drive_file_id, res.drive_link, row.id]);
  } catch (e) { console.error(`[${kind}/submit/drive]`, e.message); }
}

/* ── Summary for the tab header ───────────────────────────────────────── */
router.get('/proposals/summary', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT 'technical' AS kind, status, COUNT(*)::int AS n, 0::numeric AS value
         FROM technical_proposals WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id = $1) GROUP BY status
       UNION ALL
       SELECT 'commercial', status, COUNT(*)::int, COALESCE(SUM(total_amount), 0)
         FROM commercial_proposals WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id = $1) GROUP BY status`,
      [cid(req)]);
    res.json({ rows });
  } catch (e) { respondError(res, e); }
});

/* ════════════════════════ TECHNICAL ════════════════════════ */

router.get('/technical-proposals', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const { where, params } = listFilters(req, 'tp');
    const { rows } = await pool.query(`${TP_SELECT} WHERE ${where} ORDER BY tp.created_at DESC, tp.id DESC LIMIT 500`, params);
    res.json(rows);
  } catch (e) { respondError(res, e); }
});

router.get('/technical-proposals/:id', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(`${TP_SELECT} WHERE tp.id = $1 AND tp.deleted_at IS NULL AND ($2::int IS NULL OR tp.company_id = $2)`,
      [req.params.id, cid(req)]);
    if (!rows[0]) return res.status(404).json({ error: 'Technical proposal not found' });
    res.json(rows[0]);
  } catch (e) { respondError(res, e); }
});

function tpFields(b) {
  return [
    String(b.title || '').trim(), b.scope_of_work || null,
    JSON.stringify(b.technical_specs && typeof b.technical_specs === 'object' ? b.technical_specs : {}),
    JSON.stringify(Array.isArray(b.deliverables) ? b.deliverables.filter(Boolean) : []),
    b.exclusions || null, b.assumptions || null,
    Math.min(Math.max(parseInt(b.validity_days, 10) || 30, 1), 365), b.notes || null,
  ];
}

router.post('/technical-proposals', requirePermission('crm', 'add'), async (req, res) => {
  try {
    const companyId = cid(req);
    if (!String(req.body.title || '').trim()) throw bad('Title is required');
    const opp = await opportunityOf(pool, companyId, req.body.opportunity_id);
    const acc = await checkAccount(pool, companyId, req.body.account_id || opp?.account_id);
    if (!opp && !acc) throw bad('Choose the opportunity (or the customer) this proposal is for');
    const no = await nextNo('TP');
    const { rows } = await pool.query(
      `INSERT INTO technical_proposals
         (company_id, opportunity_id, account_id, proposal_number, title, scope_of_work, technical_specs,
          deliverables, exclusions, assumptions, validity_days, notes, status, revision, prepared_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'draft',1,$13) RETURNING *`,
      [companyId, opp?.id ?? null, acc?.id ?? null, no, ...tpFields(req.body), req.body.prepared_by || empId(req)]);
    if (opp) await pool.query(`UPDATE opportunities SET tech_proposal_id = $1, updated_at = NOW() WHERE id = $2`, [rows[0].id, opp.id]);
    logAudit({ userId: uid(req), module: 'crm', recordId: rows[0].id, recordType: 'technical_proposal', action: 'create', newData: rows[0], req });
    res.status(201).json(rows[0]);
  } catch (e) { respondError(res, e); }
});

router.put('/technical-proposals/:id', requirePermission('crm', 'edit'), captureBefore('technical_proposals'), async (req, res) => {
  try {
    const companyId = cid(req);
    const cur = await load('technical_proposals', req.params.id, companyId);
    if (cur.status !== 'draft') throw bad(`A ${cur.status} proposal can't be edited — use Revise to make a new version`, 409);
    if (!String(req.body.title || '').trim()) throw bad('Title is required');
    const opp = req.body.opportunity_id !== undefined ? await opportunityOf(pool, companyId, req.body.opportunity_id) : undefined;
    const acc = await checkAccount(pool, companyId, req.body.account_id || opp?.account_id || cur.account_id);
    const { rows } = await pool.query(
      `UPDATE technical_proposals SET title=$1, scope_of_work=$2, technical_specs=$3, deliverables=$4,
              exclusions=$5, assumptions=$6, validity_days=$7, notes=$8,
              opportunity_id=$9, account_id=$10, prepared_by=COALESCE($11, prepared_by), updated_at=NOW()
        WHERE id=$12 RETURNING *`,
      [...tpFields(req.body), opp === undefined ? cur.opportunity_id : (opp?.id ?? null), acc?.id ?? null,
       req.body.prepared_by || null, cur.id]);
    logAudit({ userId: uid(req), module: 'crm', recordId: cur.id, recordType: 'technical_proposal', action: 'update', oldData: cur, newData: rows[0], req });
    res.json(rows[0]);
  } catch (e) { respondError(res, e); }
});

/* ════════════════════════ COMMERCIAL ════════════════════════ */

router.get('/commercial-proposals', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const { where, params } = listFilters(req, 'cp');
    const { rows } = await pool.query(`${CP_SELECT} WHERE ${where} ORDER BY cp.created_at DESC, cp.id DESC LIMIT 500`, params);
    res.json(rows);
  } catch (e) { respondError(res, e); }
});

router.get('/commercial-proposals/:id', requirePermission('crm', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(`${CP_SELECT} WHERE cp.id = $1 AND cp.deleted_at IS NULL AND ($2::int IS NULL OR cp.company_id = $2)`,
      [req.params.id, cid(req)]);
    if (!rows[0]) return res.status(404).json({ error: 'Commercial proposal not found' });
    const { rows: items } = await pool.query(
      `SELECT * FROM commercial_proposal_items WHERE commercial_proposal_id = $1 ORDER BY line_no`, [req.params.id]);
    res.json({ ...rows[0], items });
  } catch (e) { respondError(res, e); }
});

router.get('/commercial-proposals/:id/items', requirePermission('crm', 'view'), async (req, res) => {
  try {
    await load('commercial_proposals', req.params.id, cid(req));
    const { rows } = await pool.query(
      `SELECT * FROM commercial_proposal_items WHERE commercial_proposal_id = $1 ORDER BY line_no`, [req.params.id]);
    res.json(rows);
  } catch (e) { respondError(res, e); }
});

function cpFields(b) {
  const pct = (v, d) => { const n = v === '' || v == null ? d : Number(v); if (!Number.isFinite(n) || n < 0 || n > 100) throw bad('Percentages must be 0–100'); return n; };
  const money = v => { const n = num(v); if (n < 0) throw bad('Amounts cannot be negative'); return n; };
  return [
    String(b.title || '').trim(),
    money(b.equipment_cost), money(b.installation_cost), money(b.civil_cost), money(b.commissioning_cost), money(b.amc_cost),
    pct(b.contingency_pct, 0), pct(b.tax_percentage, 18),
    b.payment_terms || null, b.delivery_weeks === '' || b.delivery_weeks == null ? null : parseInt(b.delivery_weeks, 10),
    b.warranty_months === '' || b.warranty_months == null ? 12 : parseInt(b.warranty_months, 10),
    b.incoterms || null, b.validity_date || null, b.notes || null,
  ];
}

async function checkTp(db, companyId, tpId) {
  if (!tpId) return null;
  const { rows } = await db.query(`SELECT id FROM technical_proposals WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, [tpId, companyId]);
  if (!rows[0]) throw bad('Technical proposal not found');
  return rows[0].id;
}

router.post('/commercial-proposals', requirePermission('crm', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    const companyId = cid(req);
    if (!String(req.body.title || '').trim()) throw bad('Title is required');
    const opp = await opportunityOf(client, companyId, req.body.opportunity_id);
    const acc = await checkAccount(client, companyId, req.body.account_id || opp?.account_id);
    if (!opp && !acc) throw bad('Choose the opportunity (or the customer) this proposal is for');
    const tpId = await checkTp(client, companyId, req.body.technical_proposal_id);
    await client.query('BEGIN');
    const no = await nextNo('CP', client);
    const { rows } = await client.query(
      `INSERT INTO commercial_proposals
         (company_id, opportunity_id, technical_proposal_id, account_id, proposal_number, title,
          equipment_cost, installation_cost, civil_cost, commissioning_cost, amc_cost, contingency_pct, tax_percentage,
          payment_terms, delivery_weeks, warranty_months, incoterms, validity_date, notes,
          status, revision, prepared_by, currency)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'draft',1,$20,'INR') RETURNING id`,
      [companyId, opp?.id ?? null, tpId, acc?.id ?? null, no, ...cpFields(req.body), req.body.prepared_by || empId(req)]);
    const id = rows[0].id;
    await writeItems(client, id, req.body.items);
    await recalcCp(client, id);
    if (opp) await client.query(`UPDATE opportunities SET comm_proposal_id = $1, updated_at = NOW() WHERE id = $2`, [id, opp.id]);
    await client.query('COMMIT');
    const out = (await pool.query(`${CP_SELECT} WHERE cp.id = $1`, [id])).rows[0];
    logAudit({ userId: uid(req), module: 'crm', recordId: id, recordType: 'commercial_proposal', action: 'create', newData: out, req });
    res.status(201).json(out);
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); respondError(res, e); }
  finally { client.release(); }
});

router.put('/commercial-proposals/:id', requirePermission('crm', 'edit'), captureBefore('commercial_proposals'), async (req, res) => {
  const client = await pool.connect();
  try {
    const companyId = cid(req);
    const cur = await load('commercial_proposals', req.params.id, companyId, client);
    if (cur.status !== 'draft') throw bad(`A ${cur.status} proposal can't be edited — use Revise to make a new version`, 409);
    if (!String(req.body.title || '').trim()) throw bad('Title is required');
    const opp = req.body.opportunity_id !== undefined ? await opportunityOf(client, companyId, req.body.opportunity_id) : undefined;
    const acc = await checkAccount(client, companyId, req.body.account_id || opp?.account_id || cur.account_id);
    const tpId = req.body.technical_proposal_id !== undefined ? await checkTp(client, companyId, req.body.technical_proposal_id) : cur.technical_proposal_id;
    await client.query('BEGIN');
    await client.query(
      `UPDATE commercial_proposals SET title=$1, equipment_cost=$2, installation_cost=$3, civil_cost=$4,
              commissioning_cost=$5, amc_cost=$6, contingency_pct=$7, tax_percentage=$8,
              payment_terms=$9, delivery_weeks=$10, warranty_months=$11, incoterms=$12, validity_date=$13, notes=$14,
              opportunity_id=$15, account_id=$16, technical_proposal_id=$17, prepared_by=COALESCE($18, prepared_by), updated_at=NOW()
        WHERE id=$19`,
      [...cpFields(req.body), opp === undefined ? cur.opportunity_id : (opp?.id ?? null), acc?.id ?? null, tpId,
       req.body.prepared_by || null, cur.id]);
    if (Array.isArray(req.body.items)) await writeItems(client, cur.id, req.body.items);
    await recalcCp(client, cur.id);
    await client.query('COMMIT');
    const out = (await pool.query(`${CP_SELECT} WHERE cp.id = $1`, [cur.id])).rows[0];
    logAudit({ userId: uid(req), module: 'crm', recordId: cur.id, recordType: 'commercial_proposal', action: 'update', oldData: cur, newData: out, req });
    res.json(out);
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); respondError(res, e); }
  finally { client.release(); }
});

// Lines only (kept for API callers): replaces the lines of a DRAFT proposal.
router.post('/commercial-proposals/:id/items', requirePermission('crm', 'edit'), async (req, res) => {
  const client = await pool.connect();
  try {
    const cur = await load('commercial_proposals', req.params.id, cid(req), client);
    if (cur.status !== 'draft') throw bad('Lines can be changed on a draft only', 409);
    await client.query('BEGIN');
    await writeItems(client, cur.id, Array.isArray(req.body) ? req.body : (req.body.items || [req.body]));
    await recalcCp(client, cur.id);
    await client.query('COMMIT');
    const { rows } = await pool.query(`SELECT * FROM commercial_proposal_items WHERE commercial_proposal_id = $1 ORDER BY line_no`, [cur.id]);
    res.json(rows);
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); respondError(res, e); }
  finally { client.release(); }
});

/* ════════════════════════ WORKFLOW (both kinds) ════════════════════════ */

const KINDS = { 'technical-proposals': ['technical_proposals', 'TP', 'technical_proposal'],
                'commercial-proposals': ['commercial_proposals', 'CP', 'commercial_proposal'] };

for (const [path, [table, kind, recordType]] of Object.entries(KINDS)) {
  router.post(`/${path}/:id/submit`, requirePermission('crm', 'edit'), async (req, res) => {
    try {
      const cur = await load(table, req.params.id, cid(req));
      if (cur.status !== 'draft') throw bad('Only a draft can be submitted', 409);
      if (kind === 'CP' && !(Number(cur.total_amount) > 0)) throw bad('Add the costs or line items before submitting', 422);
      const { rows } = await pool.query(
        `UPDATE ${table} SET status='submitted', submitted_date=CURRENT_DATE, reject_reason=NULL, updated_at=NOW() WHERE id=$1 RETURNING *`, [cur.id]);
      uploadToDrive(kind, rows[0], req);
      logAudit({ userId: uid(req), module: 'crm', recordId: cur.id, recordType, action: 'submit', newData: rows[0], req });
      res.json(rows[0]);
    } catch (e) { respondError(res, e); }
  });

  router.post(`/${path}/:id/approve`, requirePermission('crm', 'edit'), async (req, res) => {
    try {
      const cur = await load(table, req.params.id, cid(req));
      if (cur.status !== 'submitted') throw bad('Only a submitted proposal can be approved', 409);
      if (cur.prepared_by && empId(req) && String(cur.prepared_by) === String(empId(req))) {
        throw bad('The person who prepared a proposal cannot approve it — ask a colleague or manager', 403);
      }
      const { rows } = await pool.query(
        `UPDATE ${table} SET status='approved', approved_date=CURRENT_DATE, approved_by=$1, reviewed_by=$2, updated_at=NOW() WHERE id=$3 RETURNING *`,
        [uid(req), empId(req), cur.id]);
      logAudit({ userId: uid(req), module: 'crm', recordId: cur.id, recordType, action: 'approve', newData: rows[0], req });
      import('../../../services/WorkflowNotificationService.js').then(({ notifyWorkflowEvent }) => {
        notifyWorkflowEvent('approved', { module: 'CRM', recordId: cur.id, submitterId: uid(req), recipientIds: cur.prepared_by ? [cur.prepared_by] : [] }).catch(() => {});
      }).catch(() => {});
      res.json(rows[0]);
    } catch (e) { respondError(res, e); }
  });

  router.post(`/${path}/:id/reject`, requirePermission('crm', 'edit'), async (req, res) => {
    try {
      const cur = await load(table, req.params.id, cid(req));
      if (cur.status !== 'submitted') throw bad('Only a submitted proposal can be rejected', 409);
      const reason = String(req.body?.reason || '').trim();
      if (!reason) throw bad('Give a reason so the preparer knows what to change');
      const { rows } = await pool.query(
        `UPDATE ${table} SET status='rejected', reject_reason=$1, reviewed_by=$2, updated_at=NOW() WHERE id=$3 RETURNING *`,
        [reason, empId(req), cur.id]);
      logAudit({ userId: uid(req), module: 'crm', recordId: cur.id, recordType, action: 'reject', newData: { reason }, req });
      res.json(rows[0]);
    } catch (e) { respondError(res, e); }
  });

  // Revise: a new DRAFT version (revision + 1) with the same content; the old
  // one is marked 'revised' and stays readable.
  router.post(`/${path}/:id/revise`, requirePermission('crm', 'edit'), async (req, res) => {
    const client = await pool.connect();
    try {
      const o = await load(table, req.params.id, cid(req), client);
      if (!['submitted', 'approved', 'rejected'].includes(o.status)) throw bad('Only a submitted, approved or rejected proposal can be revised', 409);
      if (kind === 'CP' && o.quotation_id) throw bad('A quotation was already raised from this proposal — revise the quotation in Sales instead', 409);
      await client.query('BEGIN');
      const no = await nextNo(kind, client);
      const skip = new Set(['id', 'proposal_number', 'status', 'revision', 'original_id', 'submitted_date', 'approved_date',
        'approved_by', 'reviewed_by', 'reject_reason', 'drive_file_id', 'drive_link', 'created_at', 'updated_at', 'deleted_at', 'quotation_id', 'prepared_by']);
      const cols = Object.keys(o).filter(k => !skip.has(k));
      const vals = cols.map(k => (o[k] !== null && typeof o[k] === 'object' && !(o[k] instanceof Date) ? JSON.stringify(o[k]) : o[k]));
      const { rows } = await client.query(
        `INSERT INTO ${table} (${cols.join(', ')}, proposal_number, status, revision, original_id, prepared_by)
         VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}, $${cols.length + 1}, 'draft', $${cols.length + 2}, $${cols.length + 3}, $${cols.length + 4})
         RETURNING *`,
        [...vals, no, (o.revision || 1) + 1, o.original_id || o.id, empId(req) || o.prepared_by]);
      if (kind === 'CP') {
        await client.query(
          `INSERT INTO commercial_proposal_items
             (commercial_proposal_id, line_no, item_code, description, quantity, unit, rate, discount_pct, tax_pct, amount, hsn_code)
           SELECT $1, line_no, item_code, description, quantity, unit, rate, discount_pct, tax_pct, amount, hsn_code
             FROM commercial_proposal_items WHERE commercial_proposal_id = $2`, [rows[0].id, o.id]);
      }
      await client.query(`UPDATE ${table} SET status='revised', updated_at=NOW() WHERE id=$1`, [o.id]);
      if (o.opportunity_id) {
        await client.query(`UPDATE opportunities SET ${kind === 'TP' ? 'tech_proposal_id' : 'comm_proposal_id'} = $1 WHERE id = $2`, [rows[0].id, o.opportunity_id]);
      }
      await client.query('COMMIT');
      logAudit({ userId: uid(req), module: 'crm', recordId: rows[0].id, recordType, action: 'revise', newData: { from: o.id }, req });
      res.status(201).json(rows[0]);
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); respondError(res, e); }
    finally { client.release(); }
  });

  router.delete(`/${path}/:id`, requirePermission('crm', 'delete'), captureBefore(table), async (req, res) => {
    try {
      const cur = await load(table, req.params.id, cid(req));
      if (cur.status !== 'draft') throw bad('Only a draft can be deleted — a submitted proposal stays on record', 409);
      await pool.query(`UPDATE ${table} SET deleted_at = NOW() WHERE id = $1`, [cur.id]);
      logAudit({ userId: uid(req), module: 'crm', recordId: cur.id, recordType, action: 'delete', oldData: cur, req });
      res.json({ deleted: true });
    } catch (e) { respondError(res, e); }
  });
}

/* ── Approved CP → Quotation (Sales numbering, customer's party) ───────── */
router.post('/commercial-proposals/:id/create-quotation', requirePermission('sales', 'add'), async (req, res) => {
  const client = await pool.connect();
  let qId = null;
  try {
    const companyId = cid(req);
    await client.query('BEGIN');
    const { rows: [cp] } = await client.query(
      `SELECT cp.*, a.name AS customer_name, a.party_id, o.campaign_id, o.quotation_id AS opp_quotation_id
         FROM commercial_proposals cp
         LEFT JOIN accounts a ON a.id = cp.account_id
         LEFT JOIN opportunities o ON o.id = cp.opportunity_id
        WHERE cp.id = $1 AND cp.deleted_at IS NULL AND ($2::int IS NULL OR cp.company_id = $2)
        FOR UPDATE OF cp`, [req.params.id, companyId]);
    if (!cp) throw bad('Commercial proposal not found', 404);
    if (cp.status !== 'approved') throw bad('Approve the proposal before raising a quotation', 409);
    if (cp.quotation_id) throw bad('A quotation was already raised from this proposal', 409);
    if (!cp.party_id) throw bad('This proposal has no customer — link it to an opportunity with a customer first');

    const { default: quotationsRepository } = await import('../../sales/repositories/quotations.repository.js');
    const qNo = await quotationsRepository.getNextQuotationNumber(client, cp.company_id);
    const { rows: [q] } = await client.query(
      `INSERT INTO quotations
         (quotation_number, company_id, customer_id, customer_name, opportunity_id, campaign_id,
          quotation_date, validity_date, subtotal, tax_amount, total_amount, notes, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,CURRENT_DATE,$7,0,0,0,$8,'draft',$9) RETURNING *`,
      [qNo, cp.company_id, cp.party_id, cp.customer_name, cp.opportunity_id, cp.campaign_id ?? null,
       cp.validity_date, `From commercial proposal ${cp.proposal_number}${cp.payment_terms ? ` · Payment: ${cp.payment_terms}` : ''}`, uid(req)]);
    qId = q.id;

    // One quotation line per proposal line, plus one per cost head; contingency
    // is folded into each line's rate so the quotation total matches the proposal.
    const k = 1 + num(cp.contingency_pct) / 100;
    const lines = [];
    const heads = [['Equipment', cp.equipment_cost], ['Installation', cp.installation_cost], ['Civil works', cp.civil_cost],
                   ['Commissioning', cp.commissioning_cost], ['AMC', cp.amc_cost]];
    for (const [name, v] of heads) if (num(v) > 0) lines.push({ d: name, qty: 1, rate: num(v) * k, tax: num(cp.tax_percentage) });
    const { rows: items } = await client.query(
      `SELECT * FROM commercial_proposal_items WHERE commercial_proposal_id = $1 ORDER BY line_no`, [cp.id]);
    for (const it of items) {
      lines.push({ d: it.description, code: it.item_code, qty: num(it.quantity), rate: num(it.amount) / (num(it.quantity) || 1) * k, tax: num(it.tax_pct) });
    }
    for (const l of lines) {
      const rate = Math.round(l.rate * 100) / 100;
      const taxAmt = Math.round(l.qty * rate * l.tax) / 100;
      await client.query(
        `INSERT INTO quotation_items (quotation_id, item_description, item_code, quantity, rate, tax_percentage, tax_amount, total)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [q.id, l.d, l.code || null, l.qty, rate, l.tax, taxAmt, l.qty * rate + taxAmt]);
    }
    await client.query(`UPDATE commercial_proposals SET quotation_id = $1, updated_at = NOW() WHERE id = $2`, [q.id, cp.id]);
    if (cp.opportunity_id && !cp.opp_quotation_id) {
      await client.query(`UPDATE opportunities SET quotation_id = $1, updated_at = NOW() WHERE id = $2`, [q.id, cp.opportunity_id]);
    }
    await client.query('COMMIT');
    await quotationsRepository.updateTotals(q.id);
    const { rows: [fresh] } = await pool.query(`SELECT * FROM quotations WHERE id = $1`, [q.id]);
    logAudit({ userId: uid(req), module: 'sales', recordId: q.id, recordType: 'quotation', action: 'create',
               newData: { quotation_number: q.quotation_number, commercial_proposal_id: cp.id }, req });
    res.status(201).json({ quotation: fresh, commercial_proposal_id: cp.id });
  } catch (e) {
    if (!qId) await client.query('ROLLBACK').catch(() => {});
    else await client.query('ROLLBACK').catch(() => {});
    respondError(res, e);
  } finally { client.release(); }
});

export default router;
