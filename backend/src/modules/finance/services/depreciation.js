/**
 * Depreciation service — Companies Act 2013, Schedule II.
 * Supports SLM (Straight Line Method) and WDV (Written Down Value).
 *
 * This file is the ONE depreciation schedule (1 Dec 26). The register's
 * Depreciation tab, the monthly posting and the asset detail all read
 * buildSchedule(); the route's own copy and the page's own copy are gone.
 *
 *  - Years are Indian financial years (April–March). The first year is the FY
 *    the asset was bought in, and it is charged only for the months the asset
 *    was owned (bought in January → 3 months: Jan, Feb, Mar).
 *  - Residual value is the salvage value on the asset. 0 is a real answer and
 *    is kept; the Schedule II 5% default applies only when it is blank.
 *  - The monthly posting charges a month the asset owned, at that FY's charge
 *    divided by the months owned in that FY, dated the month's last day.
 */

import pool from '../db.js';
import journalRepo from '../repositories/journal.repository.js';

// Useful life in years per asset class (Schedule II, Companies Act 2013)
const USEFUL_LIFE = {
  computers:       3,
  servers:         6,
  office_equip:    5,
  furniture:       10,
  vehicles:        8,
  plant_machinery: 15,
  buildings:       30,
};

// fixed_assets.category holds free-text labels (e.g. 'IT Equipment',
// 'Plant & Machinery') — this maps them to the USEFUL_LIFE keys above.
// Only used as a fallback when useful_life_years isn't set on the asset.
const CATEGORY_TO_CLASS = {
  'machinery':          'plant_machinery',
  'plant & machinery':  'plant_machinery',
  'it equipment':       'computers',
  'computers & it':     'computers',
  'computers':          'computers',
  'vehicles':           'vehicles',
  'furniture':           'furniture',
  'furniture & fixtures': 'furniture',
  'land & building':    'buildings',
  'building':           'buildings',
  'buildings':          'buildings',
};

// GL accounts, by chart_of_accounts.code (live chart, checked 1 Dec 26).
//   cost:  1102 Computers & IT · 1103 Vehicles · 1104 Land & Building · 1200 Fixed Assets
//   accum: 1112 / 1113 / 1114, 1111 Furniture, 1101 general
// The purchase posting used to debit '1100' — which is "Current Assets" — for
// machinery and every unmapped category, and '1101' — which is ACCUMULATED
// DEPRECIATION — for furniture. Disposal credited '1100' for everything.
const DEPRECIATION_EXPENSE_CODE = '5040';
const DEFAULT_ACCUM_DEP_CODE = '1101';
const DEFAULT_ASSET_CODE = '1200';
const ACCOUNT_RULES = [
  { match: /computer|it equipment|laptop|desktop|server|software/i, asset: '1102', accum: '1112' },
  { match: /vehicle|car\b|truck|forklift/i,                          asset: '1103', accum: '1113' },
  { match: /land|building/i,                                         asset: '1104', accum: '1114' },
  { match: /furniture|fixture/i,                                     asset: '1200', accum: '1111' },
];
const rule = (category) => ACCOUNT_RULES.find(r => r.match.test(category || ''));
const assetAccountCode = (category) => rule(category)?.asset || DEFAULT_ASSET_CODE;
const accumDepAccountCode = (category) => rule(category)?.accum || DEFAULT_ACCUM_DEP_CODE;

// Kept for older imports.
const ACCUM_DEP_CODE_BY_CATEGORY = new Proxy({}, { get: (_, k) => (typeof k === 'string' ? accumDepAccountCode(k) : undefined) });

// Default residual value: 5% of cost (Schedule II para 4)
const DEFAULT_RESIDUAL_PCT = 0.05;

function calculateSLM(cost, residualValue, usefulLifeYears) {
  return (cost - residualValue) / usefulLifeYears;
}

function calculateWDV(openingWDV, rate) {
  return openingWDV * (rate / 100);
}

/** 'YYYY-MM-DD' (or a Date) → { y, m (1-12), d } without any UTC shift. */
function ymdParts(v) {
  if (!v) return null;
  if (v instanceof Date) return { y: v.getFullYear(), m: v.getMonth() + 1, d: v.getDate() };
  const s = String(v).slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
}
const fyStartYearOf = ({ y, m }) => (m >= 4 ? y : y - 1);
const fyLabelOf = (startYear) => `${startYear}-${String(startYear + 1).slice(-2)}`;
const pad2 = (n) => String(n).padStart(2, '0');
const lastDayOf = (y, m) => new Date(y, m, 0).getDate();

/** The asset's depreciation inputs, normalised once. */
function depInputs(asset) {
  const cost   = parseFloat(asset.purchase_cost || 0);
  const life   = parseFloat(asset.useful_life_years)
                 || USEFUL_LIFE[CATEGORY_TO_CLASS[(asset.category || '').toLowerCase()]]
                 || 5;
  const sv     = asset.salvage_value;
  const residual = sv === null || sv === undefined || sv === ''
    ? parseFloat((cost * DEFAULT_RESIDUAL_PCT).toFixed(2))
    : Math.max(0, parseFloat(sv) || 0);
  const method = (asset.depreciation_method || 'SLM').toUpperCase();
  // WDV rate that brings cost down to residual over the life (Schedule II
  // method) when the asset carries no rate; a zero residual uses 5% for the
  // formula only, or the rate would be 100%.
  const rateBase = residual > 0 ? residual : cost * DEFAULT_RESIDUAL_PCT;
  const wdvRate  = parseFloat(asset.wdv_rate || 0)
                   || (cost > 0 ? Math.round((1 - Math.pow(rateBase / cost, 1 / life)) * 10000) / 100 : 0);
  return { cost, life, residual, method, wdvRate };
}

/**
 * Full schedule, one row per financial year from the FY of purchase.
 * @returns {Array<{ year, fy, months, opening, depreciation, closing, accumulated }>}
 */
function buildSchedule(asset) {
  const { cost, life, residual, method, wdvRate } = depInputs(asset);
  if (!(cost > 0)) return [];
  const bought = ymdParts(asset.purchase_date) || ymdParts(new Date());
  const firstFy = fyStartYearOf(bought);
  // Months owned in the first FY, purchase month included (April → 12, March → 1).
  const firstMonths = ((3 - bought.m + 12) % 12) + 1;

  const slmAnnual = calculateSLM(cost, residual, life);
  const maxYears = Math.ceil(method === 'SLM' ? life + 1 : life * 3);
  const schedule = [];
  let opening = cost;

  for (let i = 0; i < maxYears; i++) {
    if (opening <= residual + 0.01) break;
    const months = i === 0 ? firstMonths : 12;
    let dep = method === 'SLM' ? slmAnnual * months / 12 : calculateWDV(opening, wdvRate) * months / 12;
    dep = Math.min(dep, opening - residual);
    dep = Math.max(0, parseFloat(dep.toFixed(2)));
    if (dep <= 0) break;
    const closing = parseFloat((opening - dep).toFixed(2));
    schedule.push({
      year: i + 1,
      fy: fyLabelOf(firstFy + i),
      months,
      opening: parseFloat(opening.toFixed(2)),
      depreciation: dep,
      closing,
      accumulated: parseFloat((cost - closing).toFixed(2)),
    });
    opening = closing;
  }
  return schedule;
}

/** 'YYYY-MM' of the month before `d` (default today, business time zone). */
function previousMonthKey(d = new Date()) {
  const y = d.getMonth() === 0 ? d.getFullYear() - 1 : d.getFullYear();
  const m = d.getMonth() === 0 ? 12 : d.getMonth();
  return `${y}-${pad2(m)}`;
}

/**
 * Post one month's depreciation for every asset the company owns.
 *
 * @param {string|number} companyId
 * @param {string} [monthKey] 'YYYY-MM' — the month being charged; defaults to
 *        last month (the cron runs on the 1st and charges the month just ended).
 * @param {{ createdBy?: number }} [opts]
 * @returns {{ month, posted, skipped, amount, errors: string[] }}
 *
 * Skips: an asset already charged for that month; an asset bought after the
 * month; an asset whose FY was charged by the retired annual run
 * (asset_depreciation_log); an asset at its residual value.
 */
/**
 * Charge ONE asset for ONE month on the caller's transaction.
 * Returns the amount charged, or 0 when skipped (already charged that month,
 * bought after it, its FY charged by the retired annual run, or at residual).
 * Updates the asset row and returns the fresh row via `out.asset`.
 */
async function chargeAssetMonth(client, asset, key, { companyId, createdBy = null, out = {} } = {}) {
  const [year, month] = key.split('-').map(Number);
  const entryDate = `${year}-${pad2(month)}-${pad2(lastDayOf(year, month))}`;
  const fyLabel   = fyLabelOf(fyStartYearOf({ y: year, m: month }));
  out.asset = asset;
  if (!asset.purchase_date || String(asset.purchase_date).slice(0, 10) > entryDate) return 0;

  const { rows: [existingMonth] } = await client.query(
    `SELECT id FROM journal_entries
     WHERE reference_type = 'depreciation'
       AND reference_id   = $1::text
       AND to_char(entry_date, 'YYYY-MM') = $2
       AND deleted_at IS NULL AND COALESCE(status, '') NOT IN ('reversed', 'cancelled')
     LIMIT 1`,
    [asset.id, key]
  );
  if (existingMonth) return 0;

  const { rows: [legacyFy] } = await client.query(
    `SELECT id FROM asset_depreciation_log WHERE asset_id = $1 AND financial_year = $2 LIMIT 1`,
    [asset.id, fyLabel]
  );
  if (legacyFy) return 0;

  const fyEntry = buildSchedule(asset).find(s => s.fy === fyLabel);
  const book    = parseFloat(asset.current_book_value ?? asset.purchase_cost);
  const floor   = depInputs(asset).residual;
  let monthlyDep = fyEntry ? fyEntry.depreciation / fyEntry.months : 0;
  monthlyDep = parseFloat(Math.min(monthlyDep, Math.max(0, book - floor)).toFixed(2));
  if (!(monthlyDep > 0)) return 0;

  const cid = companyId ?? asset.company_id;
  const assetLabel = asset.name || asset.asset_code || String(asset.id);
  const entry = await journalRepo.createEntry(client, {
    entry_number:   await journalRepo.getNextEntryNumber(client),
    entry_date:     entryDate,
    entry_type:     'Depreciation',
    reference_type: 'depreciation',
    reference_id:   String(asset.id),
    description:    `Depreciation — ${assetLabel} (${asset.asset_code}) — ${key}`,
    company_id:     cid,
    created_by:     createdBy,
  });
  await journalRepo.createLine(client, {
    journal_entry_id: entry.id, account_code: DEPRECIATION_EXPENSE_CODE,
    description: `Depreciation expense — ${assetLabel}`, debit: monthlyDep, credit: 0, company_id: cid,
  });
  await journalRepo.createLine(client, {
    journal_entry_id: entry.id, account_code: accumDepAccountCode(asset.category),
    description: `Accumulated depreciation — ${assetLabel}`, debit: 0, credit: monthlyDep, company_id: cid,
  });
  await journalRepo.postEntry(client, entry.id);

  const { rows: [fresh] } = await client.query(
    `UPDATE fixed_assets
     SET accumulated_depreciation = COALESCE(accumulated_depreciation, 0) + $1,
         current_book_value       = COALESCE(current_book_value, purchase_cost) - $1,
         updated_at               = NOW()
     WHERE id = $2 RETURNING *`,
    [monthlyDep, asset.id]
  );
  out.asset = fresh || asset;
  return monthlyDep;
}

/**
 * Charge every month of the FY that `untilKey` falls in, from April (or the
 * purchase month) up to and including `untilKey`, that is not charged yet.
 * Used before a disposal: depreciation runs up to the date the asset leaves.
 * Returns { months: n, amount, asset }.
 */
async function chargeAssetUpTo(client, asset, untilKey, opts = {}) {
  const [uy, um] = untilKey.split('-').map(Number);
  const fyStart = fyStartYearOf({ y: uy, m: um });
  const bought = ymdParts(asset.purchase_date);
  let y = fyStart, m = 4;
  if (bought && (bought.y > y || (bought.y === y && bought.m > m))) { y = bought.y; m = bought.m; }
  let current = asset, months = 0, amount = 0;
  while (y < uy || (y === uy && m <= um)) {
    const out = {};
    const amt = await chargeAssetMonth(client, current, `${y}-${pad2(m)}`, { ...opts, out });
    current = out.asset;
    if (amt > 0) { months++; amount += amt; }
    m++; if (m > 12) { m = 1; y++; }
  }
  return { months, amount: parseFloat(amount.toFixed(2)), asset: current };
}

/**
 * Post one month's depreciation for every asset the company owns.
 * @param {string} [monthKey] 'YYYY-MM' — defaults to last month (the cron runs
 *        on the 1st and charges the month just ended).
 * @returns {{ month, posted, skipped, amount, errors: string[] }}
 */
async function postMonthlyDepreciation(companyId, monthKey, opts = {}) {
  const key = /^\d{4}-\d{2}$/.test(monthKey || '') ? monthKey : previousMonthKey();
  const [year, month] = key.split('-').map(Number);
  const entryDate = `${year}-${pad2(month)}-${pad2(lastDayOf(year, month))}`;

  const client = await pool.connect();
  let posted = 0, skipped = 0, amount = 0;
  const errors = [];

  try {
    await client.query('BEGIN');

    // Every asset the company still owns (one under repair still depreciates).
    const { rows: assets } = await client.query(
      `SELECT * FROM fixed_assets
       WHERE company_id = $1
         AND LOWER(COALESCE(status, 'active')) IN ('active', 'under-maintenance', 'under_maintenance')
         AND purchase_cost > 0
         AND purchase_date IS NOT NULL AND purchase_date <= $2::date
         AND COALESCE(current_book_value, purchase_cost) > COALESCE(salvage_value, 0) + 0.01`,
      [companyId, entryDate]
    );

    for (const asset of assets) {
      await client.query('SAVEPOINT sp_asset');
      try {
        const amt = await chargeAssetMonth(client, asset, key, { companyId, createdBy: opts.createdBy ?? null });
        if (amt > 0) { posted++; amount += amt; } else skipped++;
        await client.query('RELEASE SAVEPOINT sp_asset');
      } catch (assetErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_asset');
        errors.push(`${asset.asset_code || asset.id}: ${assetErr.message}`);
      }
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return { month: key, posted, skipped, amount: parseFloat(amount.toFixed(2)), errors };
}

export {
  USEFUL_LIFE, calculateSLM, calculateWDV, buildSchedule, postMonthlyDepreciation, chargeAssetMonth, chargeAssetUpTo,
  ACCUM_DEP_CODE_BY_CATEGORY, DEFAULT_ACCUM_DEP_CODE, DEFAULT_ASSET_CODE, DEPRECIATION_EXPENSE_CODE,
  assetAccountCode, accumDepAccountCode, previousMonthKey, ymdParts, fyStartYearOf, fyLabelOf,
};
