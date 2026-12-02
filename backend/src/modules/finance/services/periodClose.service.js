/**
 * periodClose.service.js — accounting periods as the ONE control over posting
 * dates (1 Dec 26, Finance → Accounting).
 *
 * Before this there were two independent locks: a free-typed lock_date in
 * Finance Settings and the open/closed status of accounting_periods. They could
 * disagree in both directions. Now:
 *   - Periods decide. postingGuards.assertPeriodOpen refuses a date inside ANY
 *     closed period (a closed month inside an open year is closed).
 *   - lock_date is derived: syncLockDate() sets it to the end of the unbroken
 *     run of closed periods from the earliest period, after every close and
 *     reopen. Finance Settings shows it read-only. Code that still reads
 *     lock_date (assertNotLocked) therefore agrees with the periods.
 *
 * Also here: monthly period creation and the saved close checklist.
 */

// Checklist items whose tick is REQUIRED before a close. The ids match
// PeriodClosing.jsx. The year-end "retained earnings transfer" and "closing
// entries" items are not ticks: the year-end close posts that journal itself.
export const CRITICAL_MONTH_ITEMS = [
  'rec_bank', 'rec_ar', 'rec_ap', 'acc_payroll', 'acc_depr', 'acc_gst', 'tax_tds', 'rev_tb', 'rev_pl',
];
export const CRITICAL_YEAR_ITEMS = [...CRITICAL_MONTH_ITEMS, 'yr_audit', 'yr_tax'];
export const ALL_CHECKLIST_ITEMS = new Set([
  ...CRITICAL_MONTH_ITEMS, 'acc_prepaid', 'rev_invoices', 'rev_expenses',
  'yr_audit', 'yr_tax', 'yr_budget',
]);

// Who may reopen a closed period. The screen always said "CFO or Finance
// Manager"; the route let anyone with finance:approve do it.
export const REOPEN_ROLES = ['super_admin', 'superadmin', 'finance_manager', 'cfo'];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n) => String(n).padStart(2, '0');
export const ymd = (v) => {
  if (v instanceof Date) return `${v.getFullYear()}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`;
  return String(v || '').slice(0, 10);
};
const monthRange = (y, m0) => {
  const last = new Date(y, m0 + 1, 0).getDate();
  return [`${y}-${pad2(m0 + 1)}-01`, `${y}-${pad2(m0 + 1)}-${pad2(last)}`];
};
const nextDay = (d) => {
  const [y, m, dd] = d.split('-').map(Number);
  return ymd(new Date(y, m - 1, dd + 1));
};

/** 'month' | 'year' (Apr–Mar) | 'custom' */
export function periodKind(p) {
  const s = ymd(p.start_date), e = ymd(p.end_date);
  const y = +s.slice(0, 4), m0 = +s.slice(5, 7) - 1;
  const [ms, me] = monthRange(y, m0);
  if (s === ms && e === me) return 'month';
  if (s === `${y}-04-01` && e === `${y + 1}-03-31`) return 'year';
  return 'custom';
}

const err = (status, code, message) => Object.assign(new Error(message), { status, code });

/**
 * lock_date = end of the unbroken run of CLOSED periods starting at the
 * company's earliest period ('' when the first period is open). Written into
 * company_settings(finance).settings.lock_date.
 */
export async function syncLockDate(db, companyId) {
  if (companyId == null) return null;
  const { rows } = await db.query(
    `SELECT start_date, end_date, status FROM accounting_periods
      WHERE company_id = $1 ORDER BY start_date, end_date`, [companyId]);
  let lock = '';
  if (rows.length) {
    let cursor = null; // last day covered by closed periods
    const closed = rows.filter(r => r.status === 'closed').map(r => [ymd(r.start_date), ymd(r.end_date)]);
    const first = ymd(rows[0].start_date);
    let advanced = true;
    while (advanced) {
      advanced = false;
      const want = cursor ? nextDay(cursor) : first;
      for (const [s, e] of closed) {
        if (s <= want && e >= want && (!cursor || e > cursor)) { cursor = e; advanced = true; }
      }
    }
    lock = cursor || '';
  }
  await db.query(
    `INSERT INTO company_settings (company_id, module, settings, updated_at)
     VALUES ($1, 'finance', jsonb_build_object('lock_date', $2::text), NOW())
     ON CONFLICT (company_id, module)
     DO UPDATE SET settings = jsonb_set(COALESCE(company_settings.settings, '{}'::jsonb), '{lock_date}', to_jsonb($2::text)),
                   updated_at = NOW()`,
    [companyId, lock]);
  return lock;
}

/**
 * Create the 12 monthly periods of FY fyStartYear (Apr fyStartYear – Mar +1).
 * A month that already has its own period is skipped. A month inside a CLOSED
 * period is created closed, so creating months never reopens a closed year.
 */
export async function createMonthlyPeriods(db, companyId, fyStartYear) {
  const y = parseInt(fyStartYear, 10);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw err(422, 'BAD_YEAR', 'Give the financial year as its starting year, e.g. 2026 for FY 2026-27.');
  const { rows: existing } = await db.query(
    `SELECT start_date, end_date, status FROM accounting_periods WHERE company_id = $1`, [companyId]);
  const created = [];
  for (let i = 0; i < 12; i++) {
    const m0 = (3 + i) % 12;
    const yr = i < 9 ? y : y + 1;
    const [s, e] = monthRange(yr, m0);
    if (existing.some(p => ymd(p.start_date) === s && ymd(p.end_date) === e)) continue;
    const closedCover = existing.some(p => p.status === 'closed' && ymd(p.start_date) <= s && ymd(p.end_date) >= e);
    const { rows } = await db.query(
      `INSERT INTO accounting_periods (company_id, name, start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (company_id, start_date, end_date) DO NOTHING RETURNING *`,
      [companyId, `${MONTHS[m0]} ${yr}`, s, e, closedCover ? 'closed' : 'open']);
    if (rows[0]) created.push(rows[0]);
  }
  return created;
}

/** Tick / untick one checklist item on an OPEN period. */
export async function setChecklistItem(db, { companyId, periodId, itemId, done, userId, userName }) {
  if (!ALL_CHECKLIST_ITEMS.has(itemId)) throw err(422, 'BAD_ITEM', `Unknown checklist item '${itemId}'.`);
  const { rows: [p] } = await db.query(
    `SELECT id, status FROM accounting_periods WHERE id = $1 AND ($2::int IS NULL OR company_id = $2::int)`,
    [periodId, companyId]);
  if (!p) throw err(404, 'NOT_FOUND', 'Period not found.');
  if (p.status !== 'open') throw err(409, 'PERIOD_CLOSED', 'This period is closed; its checklist can no longer change.');
  const value = done ? { done: true, by: userId ?? null, by_name: userName ?? null, at: new Date().toISOString() } : null;
  const { rows: [u] } = await db.query(
    value
      ? `UPDATE accounting_periods SET close_checklist = jsonb_set(COALESCE(close_checklist,'{}'::jsonb), ARRAY[$2::text], $3::jsonb) WHERE id = $1 RETURNING close_checklist`
      : `UPDATE accounting_periods SET close_checklist = COALESCE(close_checklist,'{}'::jsonb) - $2::text WHERE id = $1 RETURNING close_checklist`,
    value ? [periodId, itemId, JSON.stringify(value)] : [periodId, itemId]);
  return u.close_checklist;
}

/** Throws unless every required item is ticked and the period's books balance. */
export async function assertReadyToClose(db, period, kind) {
  const list = kind === 'year' ? CRITICAL_YEAR_ITEMS : CRITICAL_MONTH_ITEMS;
  const ticks = period.close_checklist || {};
  const missing = list.filter(id => !ticks[id]?.done);
  if (missing.length) {
    throw err(409, 'CHECKLIST_INCOMPLETE',
      `${missing.length} critical checklist task${missing.length === 1 ? ' is' : 's are'} not ticked for this period.`);
  }
  const { rows: [tb] } = await db.query(
    `SELECT COALESCE(SUM(jl.debit),0)::numeric AS dr, COALESCE(SUM(jl.credit),0)::numeric AS cr
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.status = 'posted' AND je.deleted_at IS NULL
        AND je.entry_date BETWEEN $1 AND $2 AND ($3::int IS NULL OR je.company_id = $3::int)`,
    [ymd(period.start_date), ymd(period.end_date), period.company_id]);
  if (Math.round(parseFloat(tb.dr) * 100) !== Math.round(parseFloat(tb.cr) * 100)) {
    throw err(409, 'TB_UNBALANCED', `The trial balance for this period does not balance (debits ${tb.dr}, credits ${tb.cr}).`);
  }
}
