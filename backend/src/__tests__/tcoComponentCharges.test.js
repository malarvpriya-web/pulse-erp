import { describe, it, expect, vi } from 'vitest';
import { computeTco, TCO_DEFAULTS } from '../modules/procurement/engines/tcoEngine.js';

// Pure logic only — no database is touched.
vi.mock('../modules/shared/db.js', () => ({ default: { query: async () => ({ rows: [] }) } }));
vi.mock('../modules/finance/services/fxRate.service.js', () => ({ resolveFxRates: async () => new Map(), fxFieldsFor: () => ({}) }));
const { componentChargeFields } = await import('../modules/procurement/services/tco.service.js');
import { lineCharges } from '../modules/procurement/services/poLineCharges.js';

// 14 Dec 26 (owner): total cost of ownership is per COMPONENT. Freight and
// ordering cost recorded on the purchase of a component beat the company-wide
// figures in Procurement Settings, which are only the fallback.
const INERT = {
  ...TCO_DEFAULTS,
  cost_of_capital_pct: 0, inventory_carrying_pct: 0, ordering_cost_per_po: 0,
  inspection_cost_per_receipt: 0, expedite_cost_per_late_order: 0,
  rework_cost_pct: 0, default_freight_pct: 0, single_source_risk_pct: 0,
};
const base = { unit_price: 100, quantity: 50, reject_rate_pct: 0 };
const lineOf = (r, re) => r.lines.find(l => re.test(l.label));

describe('ordering cost per component', () => {
  const p = { ...INERT, ordering_cost_per_po: 750 };

  it('uses the charges recorded on past PO lines of this component', () => {
    const r = computeTco({ ...base, ...componentChargeFields({ ordering_cost_observed: 300, ordering_cost_sample: 4 }, {}) }, p);
    const l = lineOf(r, /Ordering/);
    expect(l.amount).toBe(300);
    expect(l.basis).toBe('observed');
    expect(l.note).toMatch(/4 past PO lines/);
  });

  it('falls back to the component\'s own ordering cost on the item master', () => {
    const r = computeTco({ ...base, ...componentChargeFields({}, { ordering_cost_per_po: 120 }) }, p);
    expect(lineOf(r, /Ordering/).amount).toBe(120);
    expect(lineOf(r, /Ordering/).basis).toBe('estimated');
  });

  it('a component set to 0 carries no ordering cost — not the company default', () => {
    const r = computeTco({ ...base, ...componentChargeFields({}, { ordering_cost_per_po: 0 }) }, p);
    expect(lineOf(r, /Ordering/)).toBeUndefined();
  });

  it('only a component with nothing recorded gets the company default, labelled assumed', () => {
    const r = computeTco({ ...base, ...componentChargeFields({}, { ordering_cost_per_po: null }) }, p);
    expect(lineOf(r, /Ordering/).amount).toBe(750);
    expect(lineOf(r, /Ordering/).basis).toBe('assumed');
    expect(r.assumptions.join(' ')).toMatch(/company default/);
  });

  it('recorded history beats the item master figure', () => {
    const f = componentChargeFields({ ordering_cost_observed: 0, ordering_cost_sample: 2 }, { ordering_cost_per_po: 500 });
    expect(f.ordering_cost_per_order).toBe(0);
    expect(f.ordering_cost_source).toBe('observed');
  });
});

describe('freight per component', () => {
  it('recorded freight per unit for this component beats the vendor-wide ratio and the assumption', () => {
    const r = computeTco({ ...base, freight_per_unit_observed: 4, freight_unit_sample: 3, freight_pct_observed: 10 },
      { ...INERT, default_freight_pct: 2 });
    const l = lineOf(r, /Freight/);
    expect(l.amount).toBe(200);              // 4 x 50, not 10% of 5,000
    expect(l.freight_source).toBe('observed');
    expect(r.completeness).toBe('complete');
  });

  it('a quote still beats recorded history', () => {
    const r = computeTco({ ...base, freight_amount: 90, freight_per_unit_observed: 4 }, INERT);
    expect(lineOf(r, /Freight/).amount).toBe(90);
    expect(lineOf(r, /Freight/).freight_source).toBe('quoted');
  });

  it('a recorded zero means delivered free, and the comparison is complete', () => {
    const r = computeTco({ ...base, freight_per_unit_observed: 0, freight_unit_sample: 1 }, { ...INERT, default_freight_pct: 2 });
    expect(lineOf(r, /Freight/)).toBeUndefined();
    expect(r.completeness).toBe('complete');
  });
});

describe('PO line charges input', () => {
  it('keeps blank as not recorded and 0 as a real zero', () => {
    expect(lineCharges({ freight_amount: '', ordering_charges: 0 })).toEqual({ charges_given: true, freight_amount: null, ordering_charges: 0 });
    expect(lineCharges({ quantity: 2 }).charges_given).toBe(false);
  });
  it('refuses a negative or non-numeric charge', () => {
    expect(() => lineCharges({ freight_amount: -1 })).toThrow(/Freight/);
    expect(() => lineCharges({ ordering_charges: 'abc' })).toThrow(/Ordering/);
  });
});

describe('inspection cost per component', () => {
  const p = { ...INERT, inspection_cost_per_receipt: 500 };

  it('uses the inspection cost recorded on past receipts of this component', () => {
    const r = computeTco({ ...base, ...componentChargeFields({ inspection_cost_observed: 180, inspection_cost_sample: 3 }, {}) }, p);
    const l = lineOf(r, /inspection/i);
    expect(l.amount).toBe(180);
    expect(l.basis).toBe('observed');
    expect(l.note).toMatch(/average of 3 past receipts/);
  });

  it('falls back to the component\'s own figure, and 0 there means not inspected', () => {
    const own = computeTco({ ...base, ...componentChargeFields({}, { inspection_cost_per_receipt: 90 }) }, p);
    expect(lineOf(own, /inspection/i).amount).toBe(90);
    expect(lineOf(own, /inspection/i).basis).toBe('estimated');
    const none = computeTco({ ...base, ...componentChargeFields({}, { inspection_cost_per_receipt: 0 }) }, p);
    expect(lineOf(none, /inspection/i)).toBeUndefined();
  });

  it('only a component with nothing recorded gets the company default, labelled assumed', () => {
    const r = computeTco({ ...base, ...componentChargeFields({}, {}) }, p);
    expect(lineOf(r, /inspection/i).amount).toBe(500);
    expect(lineOf(r, /inspection/i).basis).toBe('assumed');
    expect(r.assumptions.join(' ')).toMatch(/Inspection cost at the company default/);
  });
});
