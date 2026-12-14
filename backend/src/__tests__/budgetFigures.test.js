/**
 * Budget Management figures (1 Dec 26 rebuild) — budgetFigures.service.js.
 * Pins the rules every page shares: FY parsing, phasing, which budgets count,
 * ledger matching by department cost centre, open-PO commitments, unallocated
 * spend, forecast, and the warn-only PR/PO check.
 */
import { describe, it, expect } from 'vitest';
import {
  parseFy, monthsElapsed, budgetToDate, budgetPositions, budgetCheck, COUNTED_STATUSES,
} from '../modules/finance/services/budgetFigures.service.js';

const fy = parseFy('2026-2027');

/** A fake executor: answers each query the service makes from canned rows. */
function fakeDb({ budgets = [], lines = [], ccs = [], ledger = [], pos = [] }) {
  return {
    async query(sql, params) {
      if (/FROM budgets b/.test(sql)) {
        const statuses = params[2];
        const dept = params[3];
        return { rows: budgets.filter(b => statuses.includes(b.status) && (!dept || b.department.toLowerCase() === dept)) };
      }
      if (/FROM budget_line_items/.test(sql)) return { rows: lines.filter(l => params[0].includes(l.budget_id)) };
      if (/FROM cost_centers/.test(sql)) return { rows: ccs };
      if (/FROM journal_lines/.test(sql)) return { rows: ledger };
      if (/FROM purchase_orders/.test(sql)) return { rows: pos };
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}

describe('parseFy', () => {
  it('accepts long, short and start-year forms', () => {
    expect(parseFy('2026-2027').label).toBe('2026-2027');
    expect(parseFy('2026-27').label).toBe('2026-2027');
    expect(parseFy(2026).from).toBe('2026-04-01');
    expect(parseFy('2026-2027').to).toBe('2027-03-31');
    expect(parseFy('2026-2027').months[0]).toBe('2026-04');
    expect(parseFy('2026-2027').months[11]).toBe('2027-03');
  });
  it('rejects nonsense', () => {
    expect(parseFy('SEED finan')).toBeNull();
    expect(parseFy('2026-2028')).toBeNull();
  });
});

describe('monthsElapsed / budgetToDate', () => {
  it('counts the current month, clamps outside the year', () => {
    expect(monthsElapsed(fy, new Date(2026, 3, 1))).toBe(1);      // 1 Apr local — not 31 Mar
    expect(monthsElapsed(fy, new Date(2026, 11, 1))).toBe(9);
    expect(monthsElapsed(fy, new Date(2026, 1, 1))).toBe(0);
    expect(monthsElapsed(fy, new Date(2027, 5, 1))).toBe(12);
  });
  it('phases by line quarters, else evenly', () => {
    expect(budgetToDate(1200, [], 3)).toBe(300);
    const lines = [{ q1_amount: 100, q2_amount: 200, q3_amount: 300, q4_amount: 400 }];
    expect(budgetToDate(1000, lines, 3)).toBe(100);            // Q1 done
    expect(budgetToDate(1000, lines, 4)).toBeCloseTo(166.67);  // + 1/3 of Q2
    expect(budgetToDate(1000, lines, 12)).toBe(1000);
  });
});

describe('budgetPositions', () => {
  const base = {
    budgets: [
      { id: 1, department: 'Production', status: 'approved', total_amount: '120000', alert_pct: 90, revision_no: 0, financial_year: '2026-2027' },
      { id: 2, department: 'Sales', status: 'draft', total_amount: '50000', alert_pct: 90, revision_no: 0, financial_year: '2026-2027' },
    ],
    lines: [{ id: 10, budget_id: 1, account_id: 'acc-power', account_code: '5021', annual_amount: '60000', q1_amount: 15000, q2_amount: 15000, q3_amount: 15000, q4_amount: 15000 }],
    ccs: [{ id: 24, dept: 'production' }],
    ledger: [
      { cc: 24, account_id: 'acc-power', month: '2026-09', amount: 10000 },
      { cc: 24, account_id: 'acc-power', month: '2026-10', amount: 20000 },
      { cc: 24, account_id: 'acc-other', month: '2026-11', amount: 30000 },
      { cc: null, account_id: 'acc-power', month: '2026-11', amount: 7000 },   // untagged
    ],
    pos: [{ dept: 'production', id: 5, po_number: 'PO-5', open_amount: 40000 }],
  };
  const asOf = new Date(2026, 11, 1); // 1 Dec 26 → 9 months elapsed

  it('counts only approved/closed, matches ledger by department cost centre', async () => {
    const out = await budgetPositions({ companyId: 1, financialYear: '2026-2027', asOf, db: fakeDb(base), statuses: ['approved', 'draft'] });
    const p = out.budgets.find(b => b.id === 1);
    expect(p.actual).toBe(60000);
    expect(p.committed).toBe(40000);
    expect(p.available).toBe(20000);
    expect(p.used_pct).toBeCloseTo(83.33);
    expect(p.lines[0].actual).toBe(30000);
    expect(p.other_accounts_actual).toBe(30000);
    expect(out.totals.budget).toBe(120000);          // the draft is listed but not counted
    expect(out.unallocated).toBe(7000);
    expect(COUNTED_STATUSES).toEqual(['approved', 'closed']);
  });

  it('forecasts from the last 3 complete months', async () => {
    const out = await budgetPositions({ companyId: 1, financialYear: '2026-2027', asOf, db: fakeDb(base) });
    const p = out.budgets[0];
    // complete months Sep, Oct, Nov = 10k + 20k + 30k → avg 20k; 3 months left
    expect(p.forecast.trend_avg).toBe(20000);
    expect(p.forecast.months_left).toBe(3);
    expect(p.forecast.year_end).toBe(120000);
  });

  it('flags over budget and lists departments spending with no budget', async () => {
    const db = fakeDb({ ...base, ccs: [...base.ccs, { id: 30, dept: 'quality' }], ledger: [...base.ledger, { cc: 30, account_id: 'x', month: '2026-11', amount: 999 }], pos: [{ dept: 'production', id: 6, po_number: 'PO-6', open_amount: 100000 }] });
    const out = await budgetPositions({ companyId: 1, financialYear: '2026-2027', asOf, db });
    expect(out.budgets[0].health).toBe('over');
    expect(out.unbudgeted).toEqual([{ department: 'quality', actual: 999 }]);
  });
});

describe('budgetCheck (warn only)', () => {
  it('reports over / within / no budget', async () => {
    const db = fakeDb({
      budgets: [{ id: 1, department: 'Production', status: 'approved', total_amount: '100000', alert_pct: 90, revision_no: 0, financial_year: '2026-2027' }],
      ccs: [{ id: 24, dept: 'production' }],
      ledger: [{ cc: 24, account_id: 'a', month: '2026-11', amount: 70000 }],
      pos: [{ dept: 'production', id: 9, po_number: 'PO-9', open_amount: 20000 }],
    });
    const d = new Date(2026, 11, 1);
    // Within the year, but Q3 (Oct–Dec, limit ₹25,000 = a quarter of ₹1,00,000) already has ₹70,000
    // posted: the quarterly-limit warning (3 Dec 26).
    const q = await budgetCheck({ companyId: 1, department: 'Production', amount: 5000, date: d, db });
    expect(q.status).toBe('quarter_over');
    expect(q.quarter).toMatchObject({ quarter: 'Q3', budget: 25000, actual: 70000 });
    const over = await budgetCheck({ companyId: 1, department: 'Production', amount: 15000, date: d, db });
    expect(over.status).toBe('over');
    expect(over.available_after).toBe(-5000);
    // editing PO-9 itself must not count it twice
    expect((await budgetCheck({ companyId: 1, department: 'Production', amount: 15000, date: d, excludePoId: 9, db })).status).toBe('quarter_over');
    expect((await budgetCheck({ companyId: 1, department: 'Stores', amount: 1, date: d, db })).status).toBe('no_budget');
    expect((await budgetCheck({ companyId: 1, department: '', amount: 1, date: d, db })).status).toBe('no_department');
  });
});
