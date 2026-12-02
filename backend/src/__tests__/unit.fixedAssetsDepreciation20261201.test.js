// Fixed Assets Register audit (1 Dec 26) — the one depreciation schedule.
import { describe, it, expect } from 'vitest';
import { buildSchedule, assetAccountCode, accumDepAccountCode, previousMonthKey } from '../modules/finance/services/depreciation.js';

describe('buildSchedule — Indian FY, first year pro-rated', () => {
  it('a January purchase is charged 3 months in its first FY (not a full calendar year)', () => {
    const s = buildSchedule({ purchase_cost: 120000, salvage_value: 0, useful_life_years: 5, depreciation_method: 'SLM', purchase_date: '2026-01-15' });
    expect(s[0]).toMatchObject({ fy: '2025-26', months: 3, depreciation: 6000 });
    expect(s[1]).toMatchObject({ fy: '2026-27', months: 12, depreciation: 24000 });
    expect(s.at(-1).closing).toBe(0);
    expect(s.reduce((t, r) => t + r.depreciation, 0)).toBeCloseTo(120000, 2);
  });

  it('an April purchase gets a full first year', () => {
    const s = buildSchedule({ purchase_cost: 100000, salvage_value: 10000, useful_life_years: 3, depreciation_method: 'SLM', purchase_date: '2026-04-01' });
    expect(s[0]).toMatchObject({ fy: '2026-27', months: 12, depreciation: 30000 });
    expect(s.at(-1).closing).toBe(10000);
  });

  it('salvage 0 is kept (not replaced by the 5% default); blank uses 5%', () => {
    const zero = buildSchedule({ purchase_cost: 100000, salvage_value: 0, useful_life_years: 4, purchase_date: '2026-04-01' });
    expect(zero.at(-1).closing).toBe(0);
    const blank = buildSchedule({ purchase_cost: 100000, salvage_value: null, useful_life_years: 4, purchase_date: '2026-04-01' });
    expect(blank.at(-1).closing).toBe(5000);
  });

  it('WDV never goes below salvage', () => {
    const s = buildSchedule({ purchase_cost: 680000, salvage_value: 50000, wdv_rate: 25, useful_life_years: 8, depreciation_method: 'WDV', purchase_date: '2022-07-12' });
    expect(s[0].months).toBe(9);
    expect(Math.min(...s.map(r => r.closing))).toBeGreaterThanOrEqual(50000);
  });
});

describe('ledger accounts by category', () => {
  it('never posts cost to 1100 Current Assets or 1101 Accumulated Depreciation', () => {
    for (const c of ['Machinery', 'Plant & Machinery', 'Furniture', 'Electrical', 'Other', '']) {
      expect(['1100', '1101']).not.toContain(assetAccountCode(c));
    }
    expect(assetAccountCode('IT Equipment')).toBe('1102');
    expect(assetAccountCode('Vehicles')).toBe('1103');
    expect(assetAccountCode('Land & Building')).toBe('1104');
    expect(accumDepAccountCode('Furniture')).toBe('1111');
    expect(accumDepAccountCode('Machinery')).toBe('1101');
  });
});

describe('previousMonthKey', () => {
  it('charges the month just ended, across a year boundary', () => {
    expect(previousMonthKey(new Date(2026, 11, 1))).toBe('2026-11');
    expect(previousMonthKey(new Date(2027, 0, 1))).toBe('2026-12');
  });
});
