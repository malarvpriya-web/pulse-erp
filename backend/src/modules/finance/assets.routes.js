// backend/src/modules/finance/assets.routes.js
//
// Finance → Fixed Assets Register. fixed_assets is the one asset register
// (assets_register is a view over it since 27 Nov 26).
//
// 1 Dec 26 audit — what changed:
//  - Custodian / cost centre / make / model / yearly benefit never saved: the
//    UPDATE was built as "col = 1" (no "$"), so every Add Asset rolled back
//    and every Edit returned 500 after half-saving.
//  - Edit wrote every column from the body, so a field the form did not send
//    became NULL — status among them. A NULL-status asset dropped out of the
//    monthly depreciation run for good. Edit now writes only what was sent.
//  - Purchase posting debited 1100 "Current Assets" (and 1101 "Accumulated
//    Depreciation" for furniture); disposal credited 1100 for everything.
//    Accounts now come from depreciation.js (assetAccountCode/accumDep…).
//  - New: how the asset entered the books (bought on credit / paid from bank /
//    opening balance / bill already booked), post-opening for assets that were
//    never in the ledger, ledger check, depreciation status + "post month",
//    voucher history per asset, archive guard + restore, per-company codes.

import express from 'express';
import pool from '../../config/db.js';
import journalRepo from './repositories/journal.repository.js';
import { requirePermission } from '../../middlewares/auth.middleware.js';
import {
  buildSchedule, postMonthlyDepreciation, previousMonthKey, chargeAssetUpTo,
  assetAccountCode, accumDepAccountCode, DEFAULT_ACCUM_DEP_CODE,
} from './services/depreciation.js';
import { captureBefore } from '../../middlewares/captureBefore.js';
import { companyOf } from '../../shared/scope.js';

const router = express.Router();

const cid = (req) => companyOf(req);
const uid = (req) => req.user?.userId ?? req.user?.id ?? null;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isYmd = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const todayYmd = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const fail = (res, status, error) => res.status(status).json({ error });

// Assets the company still owns (an asset under repair is still an asset).
const OWNED = `LOWER(COALESCE(status,'active')) NOT IN ('archived','disposed','scrapped','sold','retired','decommissioned')`;
const EDITABLE_STATUSES = ['active', 'under-maintenance'];
const ENTRY_MODES = ['payable', 'bank', 'opening', 'none'];
const COST_ACCOUNTS  = ['1102', '1103', '1104', '1200'];
const ACCUM_ACCOUNTS = ['1101', '1111', '1112', '1113', '1114'];
const BANK_CODE = '1001', PAYABLE_CODE = '2001', OPENING_EQUITY_CODE = '3005';
const GAIN_CODE = '4003', LOSS_CODE = '5800';
// Vouchers that put an asset's cost on the books.
const COST_VOUCHER_TYPES = `('AssetPurchase','AssetOpening')`;

const fyOf = (d = new Date()) => {
  const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  return { label: `${y}-${String(y + 1).slice(-2)}`, start: `${y}-04-01`, end: `${y + 1}-03-31`, startYear: y };
};
// '2026-27' or 'FY2026-27' (FYContext's key) → FY window; anything else → current FY.
const fyFromQuery = (q) => {
  const m = /^(?:FY)?(\d{4})-\d{2}$/.exec(String(q || ''));
  return m ? fyOf(new Date(Number(m[1]), 5, 1)) : fyOf();
};

/* ── shared helpers ─────────────────────────────────────────────────────── */

async function loadAsset(db, id, companyId, lock = false) {
  if (!/^\d+$/.test(String(id))) return null;
  const { rows: [a] } = await db.query(
    `SELECT * FROM fixed_assets WHERE id = $1 AND ($2::int IS NULL OR company_id = $2::int) ${lock ? 'FOR UPDATE' : ''}`,
    [id, companyId]);
  return a || null;
}

/** The posted voucher that put this asset's cost on the books, if any. */
async function costVoucher(db, assetId) {
  const { rows: [je] } = await db.query(
    `SELECT id, entry_number, entry_type, entry_date FROM journal_entries
      WHERE reference_type = 'fixed_asset' AND reference_id = $1::text
        AND entry_type IN ${COST_VOUCHER_TYPES}
        AND status = 'posted' AND deleted_at IS NULL
      ORDER BY created_at LIMIT 1`, [assetId]);
  return je || null;
}

/** Accumulated depreciation already credited in the ledger for this asset. */
async function ledgerAccum(db, assetId) {
  const { rows: [r] } = await db.query(
    `SELECT COALESCE(SUM(jl.credit - jl.debit), 0)::float AS v
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.reference_id = $1::text AND je.reference_type IN ('fixed_asset','depreciation')
        AND je.status = 'posted' AND je.deleted_at IS NULL
        AND jl.account_code = ANY($2)`, [assetId, ACCUM_ACCOUNTS]);
  return r2(r.v);
}

/**
 * Write a voucher through the journal repository (so the posting guards —
 * balanced, usable accounts, period open / not locked — apply). Lines are
 * { code, debit, credit, narration }. post=false leaves it as a draft.
 */
async function writeVoucher(client, { companyId, userId, date, type, refType = 'fixed_asset', refId, description, lines, post = true }) {
  const used = lines.filter(l => r2(l.debit) > 0 || r2(l.credit) > 0);
  const { rows: accts } = await client.query(
    `SELECT code FROM chart_of_accounts
      WHERE code = ANY($1) AND is_active = true AND ($2::int IS NULL OR company_id = $2::int OR company_id IS NULL)`,
    [used.map(l => l.code), companyId]);
  const have = new Set(accts.map(a => a.code));
  const missing = [...new Set(used.map(l => l.code))].filter(c => !have.has(c));
  if (missing.length) {
    const e = new Error(`Account ${missing.join(', ')} is missing or inactive in the chart of accounts.`);
    e.status = 422; throw e;
  }
  const entry = await journalRepo.createEntry(client, {
    entry_number: await journalRepo.getNextEntryNumber(client),
    entry_date: date, entry_type: type, reference_type: refType, reference_id: String(refId),
    description, company_id: companyId, created_by: userId,
  });
  for (const l of used) {
    await journalRepo.createLine(client, {
      journal_entry_id: entry.id, account_code: l.code, description: l.narration || description,
      debit: r2(l.debit), credit: r2(l.credit), company_id: companyId,
    });
  }
  if (post) await journalRepo.postEntry(client, entry.id);
  else {
    await client.query(
      `UPDATE journal_entries SET total_debit = $2, total_credit = $3 WHERE id = $1`,
      [entry.id, r2(used.reduce((s, l) => s + r2(l.debit), 0)), r2(used.reduce((s, l) => s + r2(l.credit), 0))]);
  }
  return entry;
}

/* ── Supplier bill for a credit purchase (owner decision 2 Dec 26) ──────────
   "Bought on credit" used to post Cr AP 2001 with no bill, so Payables could
   neither show nor pay what the ledger said was owed. Now it raises an
   APPROVED supplier bill whose journal IS the purchase voucher — one posting,
   and the bill is payable from Payables like any other. It is approved by the
   asset entry itself (the asset is on the books from that moment). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function loadSupplier(db, supplierId, companyId) {
  if (!UUID_RE.test(String(supplierId || ''))) return null;
  const { rows: [p] } = await db.query(
    `SELECT id, name, payment_terms FROM parties
      WHERE id = $1::uuid AND deleted_at IS NULL AND COALESCE(is_active, true)
        AND ($2::int IS NULL OR company_id = $2::int OR company_id IS NULL)`, [supplierId, companyId]);
  return p || null;
}

async function billNumberTaken(db, number, companyId, exceptId = null) {
  const { rows } = await db.query(
    `SELECT 1 FROM bills WHERE LOWER(bill_number) = LOWER($1) AND deleted_at IS NULL
        AND company_id IS NOT DISTINCT FROM $2::int AND ($3::int IS NULL OR id <> $3::int) LIMIT 1`,
    [String(number).trim(), companyId, exceptId]);
  return rows.length > 0;
}

const addDays = (ymd, n) => {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
};
const ymdOf = (v) => (v instanceof Date
  ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
  : String(v).slice(0, 10));

async function raiseAssetBill(client, asset, { companyId, userId, supplier, voucherId }) {
  const cost = r2(asset.purchase_cost);
  const date = ymdOf(asset.purchase_date);
  const terms = Number.isInteger(supplier.payment_terms) && supplier.payment_terms >= 0 ? supplier.payment_terms : 30;
  const label = `${asset.name} (${asset.asset_code})`;
  const { rows: [bill] } = await client.query(
    `INSERT INTO bills
       (bill_number, party_name, supplier_id, bill_date, due_date, amount, subtotal, tax_amount, total_amount,
        paid_amount, balance, net_payable, status, approval_status, approved_by, approved_at, journal_entry_id,
        created_by, company_id, payment_terms, reference, notes)
     VALUES ($1,$2,$3::uuid,$4,$5,$6,$6,0,$6,0,$6,$6,'approved','Approved',$7,NOW(),$8::uuid,$7,$9,$10,$11,$12)
     RETURNING id, bill_number`,
    [String(asset.invoice_number).trim(), supplier.name, supplier.id, date, addDays(date, terms), cost,
     userId, voucherId, companyId, terms, asset.asset_code,
     `Raised from Fixed Assets — ${label}. Approved with the asset entry; its journal is the asset purchase voucher.`]);
  await client.query(
    `INSERT INTO bill_items (bill_id, description, quantity, unit_price, tax_rate, amount) VALUES ($1,$2,1,$3,0,$3)`,
    [bill.id, `Fixed asset — ${label}`, cost]);
  await client.query(`UPDATE fixed_assets SET supplier_id = $2::uuid, bill_id = $3, vendor = $4 WHERE id = $1`,
    [asset.id, supplier.id, bill.id, supplier.name]);
  return bill;
}

/** Opening voucher: cost onto the books against Opening Balance Equity. */
async function postOpening(client, asset, { companyId, userId, date }) {
  const cost = r2(asset.purchase_cost);
  const already = await ledgerAccum(client, asset.id);
  const openAccum = Math.max(0, r2(r2(asset.accumulated_depreciation) - already));
  const label = `${asset.name} (${asset.asset_code})`;
  return writeVoucher(client, {
    companyId, userId, date, type: 'AssetOpening', refId: asset.id,
    description: `Opening balance — ${label}`,
    lines: [
      { code: assetAccountCode(asset.category), debit: cost, credit: 0, narration: `Asset cost — ${label}` },
      { code: accumDepAccountCode(asset.category), debit: 0, credit: openAccum, narration: `Depreciation charged before these books — ${label}` },
      { code: OPENING_EQUITY_CODE, debit: 0, credit: r2(cost - openAccum), narration: `Opening balance — ${label}` },
    ],
  });
}

/* Custodian / cost centre / make / model / yearly benefit. Written only for
   keys the form sent; the custodian must be an employee of the same company
   and the cost centre one of its own. Returns an error string or null. */
async function setAssetExtras(db, id, body, companyId) {
  const sets = [], vals = [];
  const put = (col, v) => { vals.push(v === '' ? null : v); sets.push(`${col} = $${vals.length}`); };
  if ('custodian_employee_id' in body) {
    const eid = body.custodian_employee_id === '' || body.custodian_employee_id == null ? null : Number(body.custodian_employee_id);
    if (eid != null) {
      const { rows } = await db.query(`SELECT 1 FROM employees WHERE id = $1 AND ($2::int IS NULL OR company_id = $2::int)`, [eid, companyId]);
      if (!rows.length) return 'Custodian is not an employee of this company.';
    }
    put('custodian_employee_id', eid);
  }
  if ('cost_center_id' in body) {
    const ccid = body.cost_center_id === '' || body.cost_center_id == null ? null : Number(body.cost_center_id);
    if (ccid != null) {
      const { rows } = await db.query(`SELECT 1 FROM cost_centers WHERE id = $1 AND ($2::int IS NULL OR company_id = $2::int)`, [ccid, companyId]);
      if (!rows.length) return 'That cost centre belongs to another company.';
    }
    put('cost_center_id', ccid);
  }
  if ('annual_benefit' in body) {
    const v = body.annual_benefit === '' || body.annual_benefit == null ? null : Number(body.annual_benefit);
    if (v != null && !(Number.isFinite(v) && v >= 0)) return 'Yearly income or saving must be a positive number.';
    put('annual_benefit', v);
  }
  if ('manufacturer' in body) put('manufacturer', body.manufacturer || null);
  if ('model' in body) put('model', body.model || null);
  if (!sets.length) return null;
  vals.push(id);
  await db.query(`UPDATE fixed_assets SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
  return null;
}

/** Validate the core fields. `partial` = only check keys that are present. */
function validateCore(b, partial) {
  const has = (k) => !partial || k in b;
  if (has('asset_code') && !String(b.asset_code || '').trim()) return 'Asset code is required.';
  if (has('name') && !String(b.name || '').trim()) return 'Asset name is required.';
  if (has('purchase_date') && !isYmd(b.purchase_date)) return 'Purchase date is required.';
  if (has('purchase_date') && isYmd(b.purchase_date) && b.purchase_date > todayYmd()) return 'Purchase date cannot be in the future.';
  if (has('purchase_cost') && !(Number(b.purchase_cost) > 0)) return 'Purchase cost must be more than zero.';
  if ('salvage_value' in b && b.salvage_value !== '' && b.salvage_value != null) {
    const s = Number(b.salvage_value);
    if (!(s >= 0)) return 'Salvage value cannot be negative.';
    if ('purchase_cost' in b && s >= Number(b.purchase_cost)) return 'Salvage value must be less than the cost.';
  }
  if ('depreciation_method' in b && !['SLM', 'WDV'].includes(String(b.depreciation_method).toUpperCase())) return 'Depreciation method must be SLM or WDV.';
  if ('useful_life_years' in b && b.useful_life_years !== '' && b.useful_life_years != null
      && !(Number(b.useful_life_years) > 0 && Number(b.useful_life_years) <= 100)) return 'Useful life must be between 1 and 100 years.';
  if ('wdv_rate' in b && b.wdv_rate !== '' && b.wdv_rate != null
      && !(Number(b.wdv_rate) > 0 && Number(b.wdv_rate) <= 100)) return 'Depreciation rate must be between 0 and 100%.';
  if ('status' in b && b.status != null && !EDITABLE_STATUSES.includes(b.status)) return 'Status can be Active or Under maintenance. Use Dispose to sell or scrap.';
  for (const k of ['warranty_expiry', 'insurance_expiry']) if (k in b && b[k] && !isYmd(b[k])) return `${k.replace('_', ' ')} is not a date.`;
  return null;
}

async function codeTaken(db, code, companyId, exceptId = null) {
  const { rows } = await db.query(
    `SELECT 1 FROM fixed_assets WHERE COALESCE(company_id, 0) = COALESCE($1::int, 0) AND LOWER(asset_code) = LOWER($2) AND ($3::int IS NULL OR id <> $3::int)`,
    [companyId, String(code).trim(), exceptId]);
  return rows.length > 0;
}

const pgMsg = (e) => (e.code === '23505' ? 'That asset code is already used.' : e.message);

/* ── GET /kpis ── */
router.get('/kpis', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows: [t] } = await pool.query(`
      SELECT COUNT(*) FILTER (WHERE ${OWNED})::int AS total_assets,
             COUNT(*) FILTER (WHERE LOWER(status) = 'under-maintenance')::int AS under_maintenance,
             COUNT(*) FILTER (WHERE LOWER(status) = 'disposed')::int AS disposed,
             COALESCE(SUM(purchase_cost) FILTER (WHERE ${OWNED}), 0)::float AS total_cost,
             COALESCE(SUM(current_book_value) FILTER (WHERE ${OWNED}), 0)::float AS net_book_value,
             COALESCE(SUM(accumulated_depreciation) FILTER (WHERE ${OWNED}), 0)::float AS total_accumulated_dep
        FROM fixed_assets WHERE ($1::int IS NULL OR company_id = $1::int)`, [companyId]);
    res.json(t);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── GET /ledger-check — the register against the general ledger ─────────
   Register cost / accumulated depreciation vs the balances of the fixed-asset
   and accumulated-depreciation accounts, plus the assets that were never put
   on the books (no purchase or opening voucher). */
router.get('/ledger-check', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows: [reg] } = await pool.query(`
      SELECT COALESCE(SUM(purchase_cost), 0)::float AS cost,
             COALESCE(SUM(accumulated_depreciation), 0)::float AS accumulated
        FROM fixed_assets WHERE ${OWNED} AND ($1::int IS NULL OR company_id = $1::int)`, [companyId]);
    const { rows: accts } = await pool.query(`
      SELECT coa.id, coa.code, coa.name, COALESCE(SUM(jl.debit - jl.credit), 0)::float AS balance
        FROM chart_of_accounts coa
        LEFT JOIN journal_lines jl ON jl.account_id = coa.id
        LEFT JOIN journal_entries je ON je.id = jl.entry_id
       WHERE coa.code = ANY($2) AND ($1::int IS NULL OR coa.company_id = $1::int OR coa.company_id IS NULL)
         AND (je.id IS NULL OR (je.status = 'posted' AND je.deleted_at IS NULL AND ($1::int IS NULL OR je.company_id = $1::int)))
       GROUP BY coa.id, coa.code, coa.name ORDER BY coa.code`, [companyId, [...COST_ACCOUNTS, ...ACCUM_ACCOUNTS]]);
    const ledgerCost  = r2(accts.filter(a => COST_ACCOUNTS.includes(a.code)).reduce((s, a) => s + a.balance, 0));
    const ledgerAccumulated = r2(-accts.filter(a => ACCUM_ACCOUNTS.includes(a.code)).reduce((s, a) => s + a.balance, 0));
    const { rows: notInLedger } = await pool.query(`
      SELECT fa.id, fa.asset_code, fa.name, fa.purchase_cost::float AS cost, fa.accumulated_depreciation::float AS accumulated
        FROM fixed_assets fa
       WHERE ${OWNED} AND ($1::int IS NULL OR fa.company_id = $1::int)
         AND NOT EXISTS (SELECT 1 FROM journal_entries je WHERE je.reference_type = 'fixed_asset'
                          AND je.reference_id = fa.id::text AND je.entry_type IN ${COST_VOUCHER_TYPES}
                          AND je.status = 'posted' AND je.deleted_at IS NULL)
       ORDER BY fa.asset_code`, [companyId]);
    res.json({
      register: { cost: r2(reg.cost), accumulated: r2(reg.accumulated), book_value: r2(reg.cost - reg.accumulated) },
      ledger:   { cost: ledgerCost, accumulated: ledgerAccumulated, book_value: r2(ledgerCost - ledgerAccumulated) },
      difference: { cost: r2(reg.cost - ledgerCost), accumulated: r2(reg.accumulated - ledgerAccumulated) },
      accounts: accts.filter(a => Math.abs(a.balance) > 0.005).map(a => ({ ...a, balance: r2(a.balance) })),
      not_in_ledger: notInLedger,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── POST /post-opening — put assets that were never in the ledger on the
   books: Dr asset account (cost), Cr accumulated depreciation (charged before
   these books), Cr 3005 Opening Balance Equity (the rest). */
router.post('/post-opening', requirePermission('finance', 'approve'), async (req, res) => {
  const companyId = cid(req);
  // Opening balances are dated the first day of the current financial year —
  // the year before is normally closed and locked.
  const date = isYmd(req.body?.date) ? req.body.date : fyOf().start;
  const ids = Array.isArray(req.body?.asset_ids) ? req.body.asset_ids.map(Number).filter(Boolean) : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: assets } = await client.query(`
      SELECT fa.* FROM fixed_assets fa
       WHERE ${OWNED} AND ($1::int IS NULL OR fa.company_id = $1::int)
         AND ($2::int[] IS NULL OR fa.id = ANY($2::int[]))
         AND NOT EXISTS (SELECT 1 FROM journal_entries je WHERE je.reference_type = 'fixed_asset'
                          AND je.reference_id = fa.id::text AND je.entry_type IN ${COST_VOUCHER_TYPES}
                          AND je.status = 'posted' AND je.deleted_at IS NULL)
       ORDER BY fa.asset_code FOR UPDATE`, [companyId, ids]);
    const posted = [];
    for (const a of assets) {
      const je = await postOpening(client, a, { companyId: a.company_id ?? companyId, userId: uid(req), date });
      posted.push({ asset_code: a.asset_code, entry_number: je.entry_number });
    }
    await client.query('COMMIT');
    res.json({ posted: posted.length, vouchers: posted, date });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(e.status || 500).json({ error: e.message });
  } finally { client.release(); }
});

/* ── GET /depreciation-status — what has been charged, month by month ── */
router.get('/depreciation-status', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const fy = fyFromQuery(req.query.fy);
    const { rows } = await pool.query(`
      SELECT to_char(entry_date, 'YYYY-MM') AS month, COUNT(*)::int AS assets, COALESCE(SUM(total_debit), 0)::float AS amount
        FROM journal_entries
       WHERE reference_type = 'depreciation' AND status = 'posted' AND deleted_at IS NULL
         AND ($1::int IS NULL OR company_id = $1::int)
         AND entry_date BETWEEN $2::date AND $3::date
       GROUP BY 1 ORDER BY 1`, [companyId, fy.start, fy.end]);
    const { rows: [legacy] } = await pool.query(`
      SELECT COUNT(*)::int AS assets, COALESCE(SUM(depreciation_amount), 0)::float AS amount
        FROM asset_depreciation_log l JOIN fixed_assets fa ON fa.id = l.asset_id
       WHERE l.financial_year = $2 AND ($1::int IS NULL OR fa.company_id = $1::int)`, [companyId, fy.label]);
    const byMonth = new Map(rows.map(r => [r.month, r]));
    const lastMonth = previousMonthKey();
    const months = [];
    for (let i = 0; i < 12; i++) {
      const y = fy.startYear + (i >= 9 ? 1 : 0);
      const m = ((i + 3) % 12) + 1;
      const key = `${y}-${String(m).padStart(2, '0')}`;
      const r = byMonth.get(key);
      months.push({ month: key, assets: r?.assets || 0, amount: r2(r?.amount || 0), ended: key <= lastMonth });
    }
    const { rows: [last] } = await pool.query(`
      SELECT MAX(to_char(entry_date, 'YYYY-MM')) AS m FROM journal_entries
       WHERE reference_type = 'depreciation' AND status = 'posted' AND deleted_at IS NULL
         AND ($1::int IS NULL OR company_id = $1::int)`, [companyId]);
    res.json({
      financial_year: fy.label, months, last_posted_month: last?.m || null, previous_month: lastMonth,
      annual_run: legacy.assets ? { assets: legacy.assets, amount: r2(legacy.amount),
        note: `The retired annual run already charged FY ${fy.label} for ${legacy.assets} asset(s); the monthly run skips them for this year.` } : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── POST /post-depreciation — charge one ended month now ─────────────────
   Same function as the 1st-of-month run; each asset is charged once a month,
   so posting a month twice changes nothing. */
router.post('/post-depreciation', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const companyId = cid(req);
    if (companyId == null) return fail(res, 400, 'Pick a company first.');
    const month = String(req.body?.month || previousMonthKey());
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return fail(res, 400, 'Month must look like 2026-11.');
    if (month > previousMonthKey()) return fail(res, 400, 'Only a month that has ended can be charged.');
    const result = await postMonthlyDepreciation(companyId, month, { createdBy: uid(req) });
    res.json(result);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* ── GET /department-report — one row per department ───────────────────── */
const DEP_IN_FY = `(
  COALESCE((SELECT SUM(depreciation_amount) FROM asset_depreciation_log d WHERE d.asset_id = fa.id AND d.financial_year = $2), 0)
  + COALESCE((SELECT SUM(je.total_debit) FROM journal_entries je
               WHERE je.reference_type = 'depreciation' AND je.reference_id = fa.id::text
                 AND je.status = 'posted' AND je.deleted_at IS NULL
                 AND je.entry_date BETWEEN $3::date AND $4::date), 0))`;
router.get('/department-report', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const fy = fyFromQuery(req.query.fy);
    const { rows } = await pool.query(`
      SELECT COALESCE(NULLIF(TRIM(fa.department), ''), 'Unassigned') AS department,
             COUNT(*)::int                                            AS assets,
             COALESCE(SUM(fa.purchase_cost), 0)::float                AS cost,
             COALESCE(SUM(fa.accumulated_depreciation), 0)::float     AS accumulated_depreciation,
             COALESCE(SUM(fa.current_book_value), 0)::float           AS book_value,
             COALESCE(SUM(${DEP_IN_FY}), 0)::float                    AS depreciation_this_year,
             COALESCE(SUM(mnt.amount), 0)::float                      AS maintenance_this_year,
             COUNT(*) FILTER (WHERE LOWER(fa.status) IN ('under-maintenance','under_maintenance','breakdown'))::int AS under_repair
        FROM fixed_assets fa
        LEFT JOIN LATERAL (SELECT SUM(cost) amount FROM maintenance_logs m
                            WHERE m.asset_id = fa.id AND m.created_at >= $3::date AND m.created_at < ($4::date + 1)) mnt ON true
       WHERE ${OWNED} AND ($1::int IS NULL OR fa.company_id = $1)
       GROUP BY 1 ORDER BY cost DESC`, [companyId, fy.label, fy.start, fy.end]);
    const total = rows.reduce((t, r) => {
      for (const k of ['assets', 'cost', 'accumulated_depreciation', 'book_value', 'depreciation_this_year', 'maintenance_this_year', 'under_repair']) t[k] = (t[k] || 0) + r[k];
      return t;
    }, { department: 'Total' });
    const { rows: assets } = await pool.query(`
      SELECT fa.id, fa.asset_code, fa.name, COALESCE(NULLIF(TRIM(fa.department), ''), 'Unassigned') AS department,
             fa.current_book_value::float AS book_value, fa.annual_benefit::float AS annual_benefit,
             ${DEP_IN_FY}::float AS depreciation,
             COALESCE((SELECT SUM(cost) FROM maintenance_logs m WHERE m.asset_id = fa.id AND m.created_at >= $3::date AND m.created_at < ($4::date + 1)), 0)::float AS maintenance,
             COALESCE((SELECT SUM(downtime_hrs) FROM maintenance_logs m WHERE m.asset_id = fa.id AND m.created_at >= $3::date AND m.created_at < ($4::date + 1)), 0)::float AS downtime_hours
        FROM fixed_assets fa
       WHERE ${OWNED} AND ($1::int IS NULL OR fa.company_id = $1)
       ORDER BY fa.current_book_value DESC NULLS LAST`, [companyId, fy.label, fy.start, fy.end]);
    const perAsset = assets.map(a => {
      const cost = a.depreciation + a.maintenance;
      return { ...a, cost_of_ownership: r2(cost),
        net_return: a.annual_benefit != null ? r2(a.annual_benefit - cost) : null,
        roi_pct: a.annual_benefit != null && a.book_value > 0 ? r2(((a.annual_benefit - cost) / a.book_value) * 100) : null };
    });
    res.json({ financial_year: fy.label, departments: rows, total, assets: perAsset });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── GET /it-act-blocks — Income Tax Act block-of-assets depreciation ─────
   Tax returns pool assets by block, WDV at the block rate, half rate for an
   asset used under 180 days in the year. Working schedule only; posts nothing.
   Rates: Income Tax Rules, Appendix I. Archived rows (entered by mistake) and
   assets disposed before the year are left out. */
const IT_BLOCKS = [
  { block: 'Buildings',                  rate: 10, match: /land|building/i },
  { block: 'Furniture & Fittings',       rate: 10, match: /furniture|fitting/i },
  { block: 'Computers & Software',       rate: 40, match: /it equipment|computer|laptop|desktop|software|server(?! room)/i },
  { block: 'Motor Vehicles',             rate: 15, match: /vehicle|forklift|material handling/i },
  { block: 'Plant & Machinery (general)', rate: 15, match: /.*/ },
];
router.get('/it-act-blocks', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const fy = fyFromQuery(req.query.fy);
    const { rows } = await pool.query(`
      SELECT id, asset_code, name, category, purchase_date, purchase_cost::float AS cost, status,
             disposal_date, disposal_value::float AS disposal_value
        FROM fixed_assets
       WHERE ($1::int IS NULL OR company_id = $1) AND purchase_date IS NOT NULL
         AND purchase_date <= $2::date AND LOWER(COALESCE(status,'active')) <> 'archived'
         AND (disposal_date IS NULL OR disposal_date >= $3::date)`, [companyId, fy.end, fy.start]);
    const ms = (d) => { const [y, m, dd] = String(d).slice(0, 10).split('-').map(Number); return new Date(y, m - 1, dd).getTime(); };
    const fyStart = ms(fy.start), fyEnd = ms(fy.end);
    const blocks = new Map(IT_BLOCKS.map(b => [b.block, { block: b.block, rate: b.rate, opening_wdv: 0, additions_full: 0, additions_half: 0, sales: 0, assets: 0 }]));
    for (const a of rows) {
      const def = IT_BLOCKS.find(b => b.match.test(`${a.category || ''} ${a.name || ''}`));
      const b = blocks.get(def.block);
      b.assets += 1;
      const bought = ms(a.purchase_date);
      if (bought < fyStart) {
        const firstFy = fyOf(new Date(bought));
        const daysUsed = (ms(firstFy.end) - bought) / 864e5 + 1;
        let wdv = a.cost * (1 - (def.rate / 100) * (daysUsed < 180 ? 0.5 : 1));
        for (let y = firstFy.startYear + 1; y < fy.startYear; y++) wdv *= 1 - def.rate / 100;
        b.opening_wdv += wdv;
      } else if (bought <= fyEnd) {
        const daysUsed = (fyEnd - bought) / 864e5 + 1;
        if (daysUsed < 180) b.additions_half += a.cost; else b.additions_full += a.cost;
      }
      if (a.disposal_date && ms(a.disposal_date) <= fyEnd) b.sales += a.disposal_value || 0;
    }
    const out = [...blocks.values()].filter(b => b.assets).map(b => {
      const base = Math.max(0, b.opening_wdv + b.additions_full - b.sales);
      const dep = base * b.rate / 100 + b.additions_half * b.rate / 200;
      return { ...b, opening_wdv: r2(b.opening_wdv), additions_full: r2(b.additions_full), additions_half: r2(b.additions_half),
               sales: r2(b.sales), depreciation: r2(dep), closing_wdv: r2(base + b.additions_half - dep) };
    });
    res.json({ financial_year: fy.label, blocks: out,
      note: 'Sale value of assets disposed in the year is deducted from the block. A block that sells for more than its value, or is emptied, is a capital gain — work that out when filing.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── GET / ── */
router.get('/', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { status, category, department } = req.query;
    const params = [companyId];
    let q = `SELECT fa.*,
                    (SELECT COALESCE(e.name, TRIM(CONCAT(e.first_name, ' ', e.last_name))) FROM employees e WHERE e.id = fa.custodian_employee_id) AS custodian_name,
                    (SELECT CONCAT_WS(' · ', cc.code, cc.name) FROM cost_centers cc WHERE cc.id = fa.cost_center_id) AS cost_center_name,
                    bl.bill_number, bl.status AS bill_status, bl.balance AS bill_balance, bl.paid_amount AS bill_paid,
                    bl.total_amount AS bill_total, bl.due_date AS bill_due_date,
                    EXISTS (SELECT 1 FROM journal_entries je WHERE je.reference_type = 'fixed_asset' AND je.reference_id = fa.id::text
                             AND je.entry_type IN ${COST_VOUCHER_TYPES} AND je.status = 'posted' AND je.deleted_at IS NULL) AS in_ledger
               FROM fixed_assets fa
               LEFT JOIN bills bl ON bl.id = fa.bill_id AND bl.deleted_at IS NULL
              WHERE ($1::int IS NULL OR fa.company_id = $1::int)`;
    if (status)     { params.push(status);     q += ` AND LOWER(fa.status)=LOWER($${params.length})`; }
    if (category)   { params.push(category);   q += ` AND fa.category=$${params.length}`; }
    if (department) { params.push(department); q += ` AND fa.department=$${params.length}`; }
    q += ' ORDER BY fa.asset_code';
    const { rows } = await pool.query(q, params);
    const today = todayYmd();
    res.json(rows.map(r => ({
      ...r,
      warranty_status: r.warranty_expiry ? (String(r.warranty_expiry).slice(0, 10) < today ? 'expired' : 'valid') : 'unknown',
      fully_depreciated: parseFloat(r.current_book_value) <= parseFloat(r.salvage_value || 0) + 1,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── POST / ── */
router.post('/', requirePermission('finance', 'add'), async (req, res) => {
  const companyId = cid(req);
  const b = req.body || {};
  const err = validateCore({ ...b, asset_code: b.asset_code ?? '', name: b.name ?? '', purchase_date: b.purchase_date ?? '', purchase_cost: b.purchase_cost ?? '' }, false);
  if (err) return fail(res, 422, err);
  const mode = ENTRY_MODES.includes(b.entry_mode) ? b.entry_mode : (b.payment_method === 'cash' ? 'bank' : 'payable');
  const cost = r2(b.purchase_cost);
  const accumulated = mode === 'opening' || mode === 'none' ? r2(b.accumulated_depreciation || 0) : 0;
  if (accumulated < 0 || accumulated >= cost) return fail(res, 422, 'Depreciation already charged must be less than the cost.');

  const client = await pool.connect();
  try {
    if (await codeTaken(client, b.asset_code, companyId)) return fail(res, 409, `Asset code ${b.asset_code} is already used.`);
    let supplier = null;
    if (mode === 'payable') {
      supplier = await loadSupplier(client, b.supplier_id, companyId);
      if (!supplier) return fail(res, 422, 'Pick the supplier — a credit purchase raises a supplier bill in Payables.');
      if (!String(b.invoice_number || '').trim()) return fail(res, 422, "Enter the supplier's invoice number — it becomes the bill number.");
      if (await billNumberTaken(client, b.invoice_number, companyId)) {
        return fail(res, 409, `A supplier bill numbered ${String(b.invoice_number).trim()} already exists. If that bill is this asset, choose "Vendor bill already booked".`);
      }
      b.vendor = supplier.name;
    }
    await client.query('BEGIN');
    const { rows: [asset] } = await client.query(
      `INSERT INTO fixed_assets
         (asset_code, name, category, location, department,
          purchase_date, purchase_cost, salvage_value, useful_life_years,
          depreciation_method, wdv_rate, current_book_value, accumulated_depreciation,
          vendor, invoice_number, serial_number, warranty_expiry, insurance_expiry,
          barcode, notes, company_id, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,'active')
       RETURNING *`,
      [String(b.asset_code).trim(), String(b.name).trim(), b.category || 'Other', b.location || null, b.department || null,
       b.purchase_date, cost, r2(b.salvage_value || 0), b.useful_life_years || null,
       String(b.depreciation_method || 'SLM').toUpperCase(), b.wdv_rate || null, r2(cost - accumulated), accumulated,
       b.vendor || null, b.invoice_number || null, b.serial_number || null, b.warranty_expiry || null, b.insurance_expiry || null,
       b.barcode || null, b.notes || null, companyId]);

    const extraErr = await setAssetExtras(client, asset.id, b, companyId);
    if (extraErr) { await client.query('ROLLBACK'); return fail(res, 422, extraErr); }

    let voucher = null;
    const label = `${asset.name} (${asset.asset_code})`;
    if (mode === 'payable' || mode === 'bank') {
      voucher = await writeVoucher(client, {
        companyId, userId: uid(req), date: asset.purchase_date, type: 'AssetPurchase', refId: asset.id,
        description: `Asset purchase — ${label}${b.vendor ? ` from ${b.vendor}` : ''}${b.invoice_number ? `, invoice ${b.invoice_number}` : ''}`,
        lines: [
          { code: assetAccountCode(asset.category), debit: cost, credit: 0, narration: `Asset cost — ${label}` },
          { code: mode === 'bank' ? BANK_CODE : PAYABLE_CODE, debit: 0, credit: cost, narration: `Asset purchase — ${label}` },
        ],
      });
    } else if (mode === 'opening') {
      voucher = await postOpening(client, asset, { companyId, userId: uid(req), date: asset.purchase_date < fyOf().start ? fyOf().start : asset.purchase_date });
    }
    let bill = null;
    if (mode === 'payable') {
      bill = await raiseAssetBill(client, asset, { companyId, userId: uid(req), supplier, voucherId: voucher.id });
    }
    await client.query('COMMIT');
    res.status(201).json({
      ...asset, supplier_id: supplier?.id ?? null, bill_id: bill?.id ?? null,
      voucher: voucher ? { id: voucher.id, entry_number: voucher.entry_number } : null,
      bill: bill ? { id: bill.id, bill_number: bill.bill_number } : null,
    });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(e.status || (e.code === '23505' ? 409 : 500)).json({ error: pgMsg(e) });
  } finally { client.release(); }
});

/* ── PUT /:id — writes only the fields that were sent ─────────────────────
   Cost and purchase date are fixed once depreciation has been charged (the
   charge was worked out from them). Before that a cost change posts an
   adjustment voucher; a category change that moves the asset to another
   ledger account posts a transfer voucher. */
const UPDATABLE = ['asset_code', 'name', 'category', 'location', 'department', 'purchase_date', 'purchase_cost',
  'salvage_value', 'useful_life_years', 'depreciation_method', 'wdv_rate', 'vendor', 'invoice_number',
  'serial_number', 'warranty_expiry', 'insurance_expiry', 'barcode', 'notes', 'status', 'supplier_id'];
router.put('/:id', requirePermission('finance', 'edit'), captureBefore('fixed_assets'), async (req, res) => {
  const companyId = cid(req);
  const b = req.body || {};
  const err = validateCore(b, true);
  if (err) return fail(res, 422, err);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const a = await loadAsset(client, req.params.id, companyId, true);
    if (!a) { await client.query('ROLLBACK'); return fail(res, 404, 'Asset not found'); }
    if (!EDITABLE_STATUSES.includes(String(a.status || 'active').toLowerCase())) {
      await client.query('ROLLBACK'); return fail(res, 409, `A ${a.status} asset cannot be edited.`);
    }
    if ('asset_code' in b && String(b.asset_code).trim().toLowerCase() !== String(a.asset_code).toLowerCase()
        && await codeTaken(client, b.asset_code, a.company_id, a.id)) {
      await client.query('ROLLBACK'); return fail(res, 409, `Asset code ${b.asset_code} is already used.`);
    }

    const charged = r2(a.accumulated_depreciation) > 0 || (await client.query(
      `SELECT 1 FROM journal_entries WHERE reference_type = 'depreciation' AND reference_id = $1::text AND deleted_at IS NULL LIMIT 1`, [a.id])).rows.length > 0;
    const newCost = 'purchase_cost' in b ? r2(b.purchase_cost) : r2(a.purchase_cost);
    const costChanged = newCost !== r2(a.purchase_cost);
    const dateChanged = 'purchase_date' in b && b.purchase_date !== String(a.purchase_date).slice(0, 10);
    if ((costChanged || dateChanged) && charged) {
      await client.query('ROLLBACK');
      return fail(res, 409, 'Depreciation has already been charged on this asset, so its cost and purchase date are fixed. Pass a journal for a correction, or dispose it and add it again.');
    }
    const newSalvage = 'salvage_value' in b ? r2(b.salvage_value || 0) : r2(a.salvage_value);
    if (newSalvage >= newCost) { await client.query('ROLLBACK'); return fail(res, 422, 'Salvage value must be less than the cost.'); }

    // The supplier bill this asset raised follows cost, supplier and invoice
    // number — but only while nothing has touched it. Once it is part-paid or
    // a debit note has reduced it, Payables owns it.
    let bill = null, newSupplier = null;
    if (a.bill_id) {
      ({ rows: [bill] } = await client.query(
        `SELECT id, bill_number, supplier_id, paid_amount, balance, total_amount FROM bills WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [a.bill_id]));
    }
    const supplierChanged = 'supplier_id' in b && String(b.supplier_id || '') !== String(a.supplier_id || '');
    const invoiceChanged = 'invoice_number' in b && String(b.invoice_number || '').trim() !== String(a.invoice_number || '').trim();
    if (bill && (costChanged || supplierChanged || invoiceChanged)) {
      const touched = r2(bill.paid_amount) > 0 || r2(bill.balance) !== r2(bill.total_amount);
      if (touched) {
        await client.query('ROLLBACK');
        return fail(res, 409, `Supplier bill ${bill.bill_number} has been paid or adjusted, so this asset's cost, supplier and invoice number are fixed. Raise a debit note in Payables for a correction.`);
      }
      if (supplierChanged) {
        newSupplier = await loadSupplier(client, b.supplier_id, a.company_id);
        if (!newSupplier) { await client.query('ROLLBACK'); return fail(res, 422, 'Pick the supplier for the bill.'); }
        b.vendor = newSupplier.name;
      }
      if (invoiceChanged) {
        if (!String(b.invoice_number || '').trim()) { await client.query('ROLLBACK'); return fail(res, 422, 'The invoice number is the bill number and cannot be blank.'); }
        if (await billNumberTaken(client, b.invoice_number, a.company_id, bill.id)) {
          await client.query('ROLLBACK'); return fail(res, 409, `A supplier bill numbered ${String(b.invoice_number).trim()} already exists.`);
        }
      }
    }
    if (!bill) delete b.supplier_id;

    const sets = [], vals = [];
    for (const k of UPDATABLE) {
      if (!(k in b)) continue;
      let v = b[k];
      if (v === '') v = null;
      if (k === 'asset_code' || k === 'name') v = String(v).trim();
      if (k === 'depreciation_method') v = String(v).toUpperCase();
      vals.push(v); sets.push(`${k} = $${vals.length}`);
    }
    if (costChanged) { vals.push(r2(newCost - r2(a.accumulated_depreciation))); sets.push(`current_book_value = $${vals.length}`); }
    if (sets.length) {
      vals.push(a.id);
      await client.query(`UPDATE fixed_assets SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${vals.length}`, vals);
    }
    const extraErr = await setAssetExtras(client, a.id, b, a.company_id);
    if (extraErr) { await client.query('ROLLBACK'); return fail(res, 422, extraErr); }

    // Keep the ledger in step with the register.
    const vouchers = [];
    const cv = await costVoucher(client, a.id);
    const label = `${b.name || a.name} (${b.asset_code || a.asset_code})`;
    const oldAcct = assetAccountCode(a.category);
    const newAcct = assetAccountCode('category' in b ? b.category : a.category);
    if (cv && costChanged) {
      // Same counter-account the original voucher used.
      const { rows: [counter] } = await client.query(
        `SELECT account_code FROM journal_lines WHERE entry_id = $1 AND credit > 0 AND account_code <> ALL($2) ORDER BY credit DESC LIMIT 1`,
        [cv.id, ACCUM_ACCOUNTS]);
      const diff = r2(newCost - r2(a.purchase_cost));
      const other = counter?.account_code || PAYABLE_CODE;
      const je = await writeVoucher(client, {
        companyId: a.company_id, userId: uid(req), date: todayYmd(), type: 'AssetAdjustment', refId: a.id,
        description: `Cost corrected ${r2(a.purchase_cost)} → ${newCost} — ${label}`,
        lines: diff > 0
          ? [{ code: oldAcct, debit: diff, credit: 0 }, { code: other, debit: 0, credit: diff }]
          : [{ code: other, debit: -diff, credit: 0 }, { code: oldAcct, debit: 0, credit: -diff }],
      });
      vouchers.push(je.entry_number);
    }
    if (cv && oldAcct !== newAcct) {
      const accum = await ledgerAccum(client, a.id);
      const oldAccum = accumDepAccountCode(a.category), newAccum = accumDepAccountCode(b.category);
      const je = await writeVoucher(client, {
        companyId: a.company_id, userId: uid(req), date: todayYmd(), type: 'AssetTransfer', refId: a.id,
        description: `Category changed ${a.category} → ${b.category} — ${label}`,
        lines: [
          { code: newAcct, debit: newCost, credit: 0 }, { code: oldAcct, debit: 0, credit: newCost },
          ...(accum > 0 && oldAccum !== newAccum ? [{ code: oldAccum, debit: accum, credit: 0 }, { code: newAccum, debit: 0, credit: accum }] : []),
        ],
      });
      vouchers.push(je.entry_number);
    }
    if (bill && (costChanged || supplierChanged || invoiceChanged)) {
      await client.query(
        `UPDATE bills SET amount = $2, subtotal = $2, total_amount = $2, balance = $2, net_payable = $2,
                bill_number = $3, supplier_id = $4::uuid, party_name = COALESCE($5, party_name), updated_at = NOW()
          WHERE id = $1`,
        [bill.id, newCost, invoiceChanged ? String(b.invoice_number).trim() : bill.bill_number,
         newSupplier ? newSupplier.id : bill.supplier_id, newSupplier ? newSupplier.name : null]);
      if (costChanged) {
        await client.query(`UPDATE bill_items SET unit_price = $2, amount = $2 WHERE bill_id = $1`, [bill.id, newCost]);
      }
    }
    await client.query('COMMIT');
    const fresh = await loadAsset(pool, a.id, companyId);
    res.json({ ...fresh, vouchers });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(e.status || (e.code === '23505' ? 409 : 500)).json({ error: pgMsg(e) });
  } finally { client.release(); }
});

/* ── DELETE /:id — archive a row entered by mistake ──
   Only while it has no posted voucher: an asset that is in the ledger is
   disposed, not archived, or the ledger keeps a cost the register dropped. */
router.delete('/:id', requirePermission('finance', 'delete'), captureBefore('fixed_assets'), async (req, res) => {
  try {
    const a = await loadAsset(pool, req.params.id, cid(req));
    if (!a) return fail(res, 404, 'Asset not found');
    if (String(a.status).toLowerCase() === 'disposed') return fail(res, 409, 'A disposed asset stays in the register.');
    const { rows: v } = await pool.query(
      `SELECT entry_number FROM journal_entries WHERE reference_id = $1::text AND reference_type IN ('fixed_asset','depreciation','asset_disposal')
          AND status = 'posted' AND deleted_at IS NULL LIMIT 3`, [a.id]);
    if (v.length) return fail(res, 409, `This asset is in the ledger (${v.map(x => x.entry_number).join(', ')}). Dispose it instead of archiving.`);
    const { rows: [r] } = await pool.query(
      `UPDATE fixed_assets SET status='archived', updated_at=NOW() WHERE id=$1 RETURNING id, asset_code, name`, [a.id]);
    res.json({ success: true, archived: r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── POST /:id/restore — bring an archived row back ── */
router.post('/:id/restore', requirePermission('finance', 'edit'), captureBefore('fixed_assets'), async (req, res) => {
  try {
    const a = await loadAsset(pool, req.params.id, cid(req));
    if (!a) return fail(res, 404, 'Asset not found');
    if (String(a.status).toLowerCase() !== 'archived') return fail(res, 409, 'Only an archived asset can be restored.');
    await pool.query(`UPDATE fixed_assets SET status='active', updated_at=NOW() WHERE id=$1`, [a.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── GET /:id/depreciation — schedule + every voucher for the asset ── */
router.get('/:id/depreciation', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const asset = await loadAsset(pool, req.params.id, cid(req));
    if (!asset) return fail(res, 404, 'Asset not found');
    const schedule = buildSchedule(asset);
    const { rows: vouchers } = await pool.query(`
      SELECT je.id, je.entry_number, je.entry_date, je.entry_type, je.reference_type, je.status, je.description,
             je.total_debit::float AS amount,
             (SELECT json_agg(json_build_object('account_id', jl.account_id, 'code', jl.account_code, 'name', jl.account_name,
                                                'debit', jl.debit::float, 'credit', jl.credit::float) ORDER BY jl.debit DESC)
                FROM journal_lines jl WHERE jl.entry_id = je.id) AS lines
        FROM journal_entries je
       WHERE je.reference_id = $1::text AND je.reference_type IN ('fixed_asset','depreciation','asset_disposal')
         AND je.deleted_at IS NULL
       ORDER BY je.entry_date, je.created_at`, [asset.id]);
    const { rows: log } = await pool.query(
      `SELECT financial_year, opening_value::float, depreciation_amount::float, closing_value::float, method
         FROM asset_depreciation_log WHERE asset_id = $1 ORDER BY financial_year`, [asset.id]);
    res.json({ data: { asset, schedule, vouchers, annual_log: log,
      accounts: { asset: assetAccountCode(asset.category), accumulated: accumDepAccountCode(asset.category) } } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── POST /:id/dispose ──
   1. Charges this year's depreciation up to and including the disposal month
      (anything not charged yet) — an asset depreciates until the day it leaves.
   2. Posts the disposal voucher: Dr bank (sale value) + Dr accumulated
      depreciation, Cr asset cost, and the gain (Cr 4003 Other Income) or loss
      (Dr 5800). Posted at once (1 Dec 26 owner decision): only users with
      Finance approve rights can dispose, and a draft left unposted would leave
      the register (disposed) and the ledger (still owned) disagreeing.
   An asset that was never put on the books has no cost to take out — post its
   opening balance first. */
router.post('/:id/dispose', requirePermission('finance', 'approve'), async (req, res) => {
  const companyId = cid(req);
  const { disposal_value, disposal_date, notes } = req.body || {};
  const dispVal = Number(disposal_value);
  if (disposal_value === '' || disposal_value == null || !(dispVal >= 0)) return fail(res, 422, 'Sale value is required (0 if scrapped for nothing).');
  if (!isYmd(disposal_date)) return fail(res, 422, 'Disposal date is required.');
  if (disposal_date > todayYmd()) return fail(res, 422, 'Disposal date cannot be in the future.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const asset = await loadAsset(client, req.params.id, companyId, true);
    if (!asset) { await client.query('ROLLBACK'); return fail(res, 404, 'Asset not found'); }
    const st = String(asset.status || 'active').toLowerCase();
    if (!EDITABLE_STATUSES.includes(st)) { await client.query('ROLLBACK'); return fail(res, 409, `This asset is ${st}.`); }
    if (disposal_date < String(asset.purchase_date).slice(0, 10)) { await client.query('ROLLBACK'); return fail(res, 422, 'Disposal date is before the purchase date.'); }
    if (!(await costVoucher(client, asset.id))) {
      await client.query('ROLLBACK');
      return fail(res, 409, 'This asset is not in the ledger yet, so there is no cost to take out. Post its opening balance first (Dashboard → Register vs ledger).');
    }

    const charged = await chargeAssetUpTo(client, asset, disposal_date.slice(0, 7), { companyId: asset.company_id, createdBy: uid(req) });
    const cost     = r2(asset.purchase_cost);
    const accumDep = await ledgerAccum(client, asset.id);
    const bookVal  = r2(cost - accumDep);
    const gainLoss = r2(dispVal - bookVal);
    const label = `${asset.name} (${asset.asset_code})`;
    const je = await writeVoucher(client, {
      companyId: asset.company_id, userId: uid(req), date: disposal_date, type: 'AssetDisposal',
      refType: 'asset_disposal', refId: asset.id,
      description: `Asset disposal — ${label}${notes ? ` — ${notes}` : ''}`,
      lines: [
        { code: BANK_CODE, debit: dispVal, credit: 0, narration: `Sale proceeds — ${label}` },
        { code: accumDepAccountCode(asset.category), debit: accumDep, credit: 0, narration: `Accumulated depreciation cleared — ${label}` },
        { code: LOSS_CODE, debit: gainLoss < 0 ? -gainLoss : 0, credit: 0, narration: `Loss on disposal — ${label}` },
        { code: assetAccountCode(asset.category), debit: 0, credit: cost, narration: `Asset cost removed — ${label}` },
        { code: GAIN_CODE, debit: 0, credit: gainLoss > 0 ? gainLoss : 0, narration: `Gain on disposal — ${label}` },
      ],
    });
    await client.query(
      `UPDATE fixed_assets SET status='disposed', current_book_value=0, disposal_date=$2, disposal_value=$3,
              disposal_journal_id=$4, updated_at=NOW(),
              notes=CONCAT(COALESCE(notes,''), $5::text)
        WHERE id=$1`,
      [asset.id, disposal_date, dispVal, je.id, notes ? `${asset.notes ? ' | ' : ''}Disposal: ${notes}` : '']);
    await client.query('COMMIT');
    res.json({
      asset_id: asset.id, asset_code: asset.asset_code, disposal_value: dispVal, book_value: bookVal,
      gain_loss: gainLoss, gain_loss_type: gainLoss > 0 ? 'gain' : gainLoss < 0 ? 'loss' : 'nil',
      depreciation_charged: { months: charged.months, amount: charged.amount },
      journal_entry: { id: je.id, entry_number: je.entry_number, status: 'posted' },
    });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(e.status || 500).json({ error: e.message });
  } finally { client.release(); }
});

/* ── POST /run-depreciation — RETIRED (410) ── use /post-depreciation. */
router.post('/run-depreciation', requirePermission('finance', 'approve'), async (req, res) => {
  res.status(410).json({ error: 'This endpoint is retired. Depreciation posts on the 1st of every month for the month just ended; use Post depreciation on the Depreciation tab to charge a month now.' });
});

/* ── GET /depreciation-log ── (the retired annual run's history) */
router.get('/depreciation-log', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const params = [companyId];
    let q = `SELECT l.*, a.asset_code, a.name AS asset_name
               FROM asset_depreciation_log l JOIN fixed_assets a ON a.id = l.asset_id
              WHERE ($1::int IS NULL OR a.company_id = $1::int)`;
    if (req.query.asset_id) { params.push(req.query.asset_id); q += ` AND l.asset_id=$${params.length}`; }
    q += ' ORDER BY l.asset_id, l.financial_year';
    const { rows } = await pool.query(q, params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

export { DEFAULT_ACCUM_DEP_CODE };
export default router;
