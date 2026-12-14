import pool from '../../shared/db.js';
import {
  SCORECARD_DIMENSIONS, scorecardOverall, scorecardRisk,
} from '../../../shared/vendorScore.js';

/**
 * The ONE writer of vendor_scorecards (10 Dec 26).
 *
 * Vendor Center → Scorecard (POST /vendor-portal/scorecards) and Vendor 360 →
 * Scorecard (POST /vendor-360/:id/scorecard) both upserted the same
 * (vendor, year, quarter) row with different formulas and even a different
 * vocabulary in risk_rating ('Low/Medium/High' vs 'Preferred/Approved…').
 * Whichever saved last silently rewrote the other. Both routes call this now.
 */
export class ScorecardError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export async function saveVendorScorecard({ companyId, vendorId, year, quarter, scores = {}, remarks = null, userId = null }) {
  const vId = parseInt(vendorId, 10);
  if (!vId) throw new ScorecardError(400, 'Choose a vendor.');
  const now = new Date();
  const y = parseInt(year, 10) || now.getFullYear();
  const q = parseInt(quarter, 10) || (Math.floor(now.getMonth() / 3) + 1);
  if (q < 1 || q > 4) throw new ScorecardError(400, 'Quarter must be 1 to 4.');
  if (y < 2000 || y > 2100) throw new ScorecardError(400, 'Enter a valid year.');

  const clean = {};
  for (const k of SCORECARD_DIMENSIONS) {
    const v = scores[k];
    if (v === null || v === undefined || v === '') { clean[k] = null; continue; }
    const n = Number(v);
    if (Number.isNaN(n) || n < 0 || n > 100) throw new ScorecardError(400, `${k.replace('_score', '')} must be between 0 and 100.`);
    clean[k] = n;
  }
  const overall = scorecardOverall(clean);
  if (overall === null) throw new ScorecardError(400, 'Score at least one dimension.');

  const { rows: [v] } = await pool.query(
    `SELECT id FROM vendors WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, [vId, companyId ?? null]);
  if (!v) throw new ScorecardError(404, 'Vendor not found.');

  const { rows: [row] } = await pool.query(`
    INSERT INTO vendor_scorecards
      (vendor_id, company_id, period_year, period_quarter,
       quality_score, delivery_score, cost_score, support_score, compliance_score, documentation_score,
       overall_score, risk_rating, remarks, evaluated_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT (vendor_id, period_year, period_quarter) DO UPDATE SET
      quality_score=EXCLUDED.quality_score, delivery_score=EXCLUDED.delivery_score,
      cost_score=EXCLUDED.cost_score, support_score=EXCLUDED.support_score,
      compliance_score=EXCLUDED.compliance_score, documentation_score=EXCLUDED.documentation_score,
      overall_score=EXCLUDED.overall_score, risk_rating=EXCLUDED.risk_rating,
      remarks=EXCLUDED.remarks, evaluated_by=EXCLUDED.evaluated_by, updated_at=NOW()
    RETURNING *`,
  [vId, companyId ?? null, y, q,
    clean.quality_score, clean.delivery_score, clean.cost_score, clean.support_score,
    clean.compliance_score, clean.documentation_score,
    overall, scorecardRisk(overall), remarks || null, userId]);
  return row;
}

export default { saveVendorScorecard, ScorecardError };
