// Financial Reports page logic (1 Dec 26): local-date periods, comparison
// windows, ageing buckets and the balance-sheet equity lines.
import { describe, it, expect, vi } from 'vitest';
vi.mock('@/services/api/client', () => ({ default: { get: vi.fn(async () => ({ data: {} })) } }));
vi.mock('@/context/FYContext', () => ({ useFY: () => ({ fyParams: {} }) }));
vi.mock('@/components/core/FYSelector', () => ({ default: () => null }));
vi.mock('@/components/pulse-ui', () => ({ PageHero: () => null, PageShell: ({ children }) => children }));
import { ymd, rangeFor, prevRangeOf, adaptAR, adaptAP, adaptBS, adaptCF } from './pages/Reports.jsx';

describe('period ranges use LOCAL dates', () => {
  it('month = the prior whole month, never shifted a day by UTC', () => {
    // 1 Dec 2026 00:30 local — toISOString() would have said 30 Nov.
    expect(rangeFor('month', new Date(2026, 11, 1, 0, 30))).toEqual({ start: '2026-11-01', end: '2026-11-30' });
  });
  it('quarter = current India FY quarter to date', () => {
    expect(rangeFor('quarter', new Date(2026, 11, 1))).toEqual({ start: '2026-10-01', end: '2026-12-01' });
    expect(rangeFor('quarter', new Date(2027, 1, 10))).toEqual({ start: '2027-01-01', end: '2027-02-10' });
  });
  it('year = FY from 1 April to date', () => {
    expect(rangeFor('year', new Date(2027, 2, 31))).toEqual({ start: '2026-04-01', end: '2027-03-31' });
  });
  it('ymd pads', () => { expect(ymd(new Date(2026, 0, 5))).toBe('2026-01-05'); });
});

describe('comparison window', () => {
  it('month → previous whole month', () => {
    expect(prevRangeOf('month', '2026-11-01', '2026-11-30')).toMatchObject({ start: '2026-10-01', end: '2026-10-31', label: 'Oct 26' });
    expect(prevRangeOf('month', '2026-03-01', '2026-03-31')).toMatchObject({ start: '2026-02-01', end: '2026-02-28' });
  });
  it('year → same span last FY', () => {
    expect(prevRangeOf('year', '2026-04-01', '2026-12-01')).toMatchObject({ start: '2025-04-01', end: '2025-12-01' });
  });
  it('custom → equal-length period just before', () => {
    expect(prevRangeOf('custom', '2026-11-11', '2026-11-20')).toMatchObject({ start: '2026-11-01', end: '2026-11-10', label: 'Prev. 10 days' });
  });
});

describe('ageing buckets are days past due', () => {
  it('maps every API bucket to its own column (1–30 is not "31–60")', () => {
    const ar = adaptAR({ rows: [
      { id: 1, customer_name: 'A', balance: '100', ageing_bucket: 'current' },
      { id: 2, customer_name: 'A', balance: '10',  ageing_bucket: '1-30' },
      { id: 3, customer_name: 'A', balance: '20',  ageing_bucket: '31-60' },
      { id: 4, customer_name: 'A', balance: '30',  ageing_bucket: '61-90' },
      { id: 5, customer_name: 'A', balance: '40',  ageing_bucket: '90+' },
    ] });
    expect(ar).toHaveLength(1);
    expect(ar[0]).toMatchObject({ notDue: 100, d1: 10, d31: 20, d61: 30, d90: 40 });
    expect(ar[0].invoices).toHaveLength(5);
  });
  it('AP reads the supplier-level columns', () => {
    expect(adaptAP({ rows: [{ supplier_name: 'S', not_yet_due: '1', due_1_30: '2', due_31_60: '3', due_61_90: '4', due_90plus: '5' }] })[0])
      .toMatchObject({ party: 'S', notDue: 1, d1: 2, d31: 3, d61: 4, d90: 5 });
  });
});

describe('balance sheet', () => {
  it('lists current-year profit so equity lines add up to Total Equity', () => {
    const bs = adaptBS({
      current_assets: [{ id: 'a', name: 'AR', balance: 560000 }], fixed_assets: [], current_liabilities: [],
      long_term_liabilities: [], equity_accounts: [],
      retained_earnings: -89289.06, current_year_earnings: 560000, total_equity: 470710.94,
      total_current_assets: 560000, total_fixed_assets: -89289.06, total_assets: 470710.94, balanced: true,
    });
    const sum = bs.equity.items.reduce((s, i) => s + i.amount, 0);
    expect(sum).toBeCloseTo(bs.equity.total, 2);
    expect(bs.equity.items.map(i => i.name)).toContain('Current year profit / (loss)');
  });
  it('cash rows keep the account id for the ledger link', () => {
    expect(adaptCF({ accounts: [{ account_id: 'x', account_code: '1001', account_name: 'Cash', cash_in: 5, cash_out: 2, net_movement: 3 }] }).accounts[0].id).toBe('x');
  });
});
