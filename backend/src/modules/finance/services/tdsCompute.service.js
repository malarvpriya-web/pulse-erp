// TDS computation — ONE implementation (1 Dec 26, Finance → Tax & Compliance).
//
// Before: three calculators that disagreed. /gst/tds/compute (no threshold
// history, cess on everything), /tds/compute (cumulative threshold, ignored the
// lower-deduction certificate) and a browser fallback in each page. The TDS
// register stored whatever figures the browser sent.
//
// Rules applied here:
//  • Threshold is cumulative per deductee per financial year: only the part of
//    the payment above what is left of the threshold is taxed.
//  • Rate: a valid section 197 lower/nil-deduction certificate on the payment
//    date wins; else rate with PAN; without a valid PAN, section 206AA — the
//    higher of twice the rate, the stated no-PAN rate and 20% (194Q: 5%).
//  • No surcharge and no health & education cess: on TDS from payments to
//    RESIDENTS (every section in this master) the rate is the rate. Surcharge
//    and cess apply to salary TDS (payroll) and payments to non-residents only.
//    The old code added 4% cess on top of every deduction — over-deducting.
//
// Section rates/thresholds below are DEFAULTS for a new deductee; each
// deductee keeps its own editable rate and threshold. Verify them with the CA
// against the current Finance Act before relying on them.

export const PAN_FORMAT = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

export const TDS_SECTIONS = {
  '192':  { description: 'Salary',                        rate_with_pan: 0,   rate_without_pan: 0,  threshold: 250000, note: 'Slab-based; computed by payroll' },
  '194A': { description: 'Interest (non-bank)',            rate_with_pan: 10,  rate_without_pan: 20, threshold: 10000 },
  '194C': { description: 'Contractor / sub-contractor',    rate_with_pan: 2,   rate_without_pan: 20, threshold: 100000, note: '1% if the contractor is an individual/HUF; ₹30,000 single-payment limit also applies' },
  '194D': { description: 'Insurance commission',           rate_with_pan: 2,   rate_without_pan: 20, threshold: 20000 },
  '194H': { description: 'Commission / brokerage',         rate_with_pan: 2,   rate_without_pan: 20, threshold: 20000 },
  '194I': { description: 'Rent — land / building',         rate_with_pan: 10,  rate_without_pan: 20, threshold: 600000, note: '₹50,000 per month' },
  '194IA':{ description: 'Rent — plant / machinery',       rate_with_pan: 2,   rate_without_pan: 20, threshold: 600000, note: '₹50,000 per month' },
  '194J': { description: 'Professional / technical fees',  rate_with_pan: 10,  rate_without_pan: 20, threshold: 50000, note: '2% for technical services' },
  '194Q': { description: 'Purchase of goods (> ₹50L/yr)',  rate_with_pan: 0.1, rate_without_pan: 5,  threshold: 5000000, note: 'Buyer turnover above ₹10 Cr; per seller per year' },
  '194R': { description: 'Perquisites / benefits in kind', rate_with_pan: 10,  rate_without_pan: 20, threshold: 20000 },
};

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

/** 'YYYY-MM-DD' → '2026-2027' */
export function fyOfDate(d) {
  const [y, m] = String(d).slice(0, 10).split('-').map(Number);
  const s = m >= 4 ? y : y - 1;
  return `${s}-${s + 1}`;
}

/** 'YYYY-MM-DD' → 'Q1'..'Q4' (Apr–Jun = Q1). Read from the string — no Date, no TZ shift. */
export function quarterOfDate(d) {
  const m = Number(String(d).slice(5, 7));
  if (m >= 4 && m <= 6) return 'Q1';
  if (m >= 7 && m <= 9) return 'Q2';
  if (m >= 10) return 'Q3';
  return 'Q4';
}

const isoDay = (v) => (v instanceof Date ? v.toLocaleDateString('en-CA') : v ? String(v).slice(0, 10) : null);

/** Rate for a deductee on a date: { rate, basis } */
export function tdsRateFor(deductee, onDate) {
  const from = isoDay(deductee.lower_deduction_valid_from);
  const to = isoDay(deductee.lower_deduction_valid_to);
  if (deductee.lower_deduction_cert_number && deductee.lower_deduction_rate !== null && deductee.lower_deduction_rate !== undefined
      && from && to && onDate >= from && onDate <= to) {
    return { rate: Number(deductee.lower_deduction_rate), basis: 'ldc' };
  }
  const withPan = Number(deductee.rate_with_pan || 0);
  const pan = String(deductee.pan || '').trim().toUpperCase();
  if (PAN_FORMAT.test(pan)) return { rate: withPan, basis: 'pan' };
  const stated = Number(deductee.rate_without_pan || 0);
  const rate = deductee.section === '194Q' ? Math.max(5, stated) : Math.max(20, 2 * withPan, stated);
  return { rate, basis: 'no_pan' };
}

/**
 * Compute TDS on one payment to a deductee.
 * @returns {{ value } | { error, http }}
 */
export async function computeTds(db, { companyId, deductee_id, payment_amount, payment_date, excludeTxnId = null }) {
  const amount = Number(payment_amount);
  if (!Number.isFinite(amount) || amount <= 0) return { http: 422, error: 'Enter the payment amount (more than 0).' };
  const date = String(payment_date || new Date().toLocaleDateString('en-CA')).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00`).getTime())) {
    return { http: 422, error: 'Payment date must be a valid date.' };
  }
  if (!deductee_id) return { http: 422, error: 'Choose the deductee.' };
  const { rows: [deductee] } = await db.query(
    'SELECT * FROM tds_deductees WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL', [deductee_id, companyId]);
  if (!deductee) return { http: 404, error: 'Deductee not found' };
  if (!deductee.is_active) return { http: 422, error: `${deductee.party_name} is deactivated — reactivate it first.` };

  const fy = fyOfDate(date);
  const { rows: [cum] } = await db.query(`
    SELECT COALESCE(SUM(payment_amount), 0)::float AS paid
      FROM tds_transactions
     WHERE deductee_id = $1 AND company_id = $2 AND financial_year = $3 AND payment_date <= $4
       AND ($5::int IS NULL OR id <> $5)`, [deductee.id, companyId, fy, date, excludeTxnId]);
  const before = Number(cum.paid || 0);
  const threshold = Number(deductee.threshold_limit || 0);
  let taxable = amount;
  let note;
  if (before + amount <= threshold) {
    taxable = 0;
    note = `Within the threshold: ₹${(before + amount).toLocaleString('en-IN')} paid this year against a limit of ₹${threshold.toLocaleString('en-IN')}. No TDS.`;
  } else if (before < threshold) {
    taxable = amount - (threshold - before);
    note = `Threshold crossed with this payment — TDS on ₹${taxable.toLocaleString('en-IN')}, the part above the ₹${threshold.toLocaleString('en-IN')} limit.`;
  } else {
    note = `Threshold already crossed this year (₹${before.toLocaleString('en-IN')} paid) — TDS on the whole payment.`;
  }
  const { rate, basis } = tdsRateFor(deductee, date);
  if (basis === 'ldc') note += ` Lower-deduction certificate ${deductee.lower_deduction_cert_number} applied (${rate}%).`;
  if (basis === 'no_pan') note += ` No valid PAN — higher rate under section 206AA (${rate}%).`;
  const tds = round2(taxable * rate / 100);
  return {
    value: {
      deductee: { id: deductee.id, party_name: deductee.party_name, section: deductee.section },
      section: deductee.section,
      payment_date: date,
      financial_year: fy,
      quarter: quarterOfDate(date),
      payment_amount: round2(amount),
      cumulative_this_fy: round2(before),
      threshold_limit: threshold,
      taxable_base: round2(taxable),
      tds_rate: rate,
      rate_basis: basis,
      tds_amount: tds,
      surcharge: 0,
      education_cess: 0,
      total_tds: tds,
      net_payment: round2(amount - tds),
      breakdown_note: note,
    },
  };
}
