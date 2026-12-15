// backend/src/modules/crm/customerHealth.service.js
// Phase 49F — Customer Health Score Engine
// 9-dimension scoring model, early-warning system, segmentation, risk prediction.

import pool from '../../config/db.js';
import { sqlSalesOrderBooked } from '../../shared/statusSets.js';

// ── Cache (TTL 5 min per customer, 2 min for aggregates) ─────────────────────
const _cache = new Map();
function cacheGet(key) {
  const e = _cache.get(key);
  if (!e) return null;
  if (Date.now() > e.expiresAt) { _cache.delete(key); return null; }
  return e.data;
}
function cacheSet(key, data, ttlMs = 300_000) {
  _cache.set(key, { data, expiresAt: Date.now() + ttlMs });
}
export function invalidateCache(customerId, companyId) {
  _cache.delete(`health_${customerId}_${companyId}`);
  _cache.delete(`dashboard_${companyId}`);
  _cache.delete(`alerts_${companyId}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// DIMENSION 1: REVENUE SCORE  (max 20)
// Evaluates: revenue growth, repeat orders, order frequency
// ─────────────────────────────────────────────────────────────────────────────
async function calcRevenueScore(customerId, companyId) {
  let score = 0;
  let details = {};

  try {
    // Total revenue (paid invoices)
    // customerId is parties.id (uuid); invoices.customer_id is the live uuid FK.
    // invoices.party_id is a separate, dead legacy integer column (always NULL) —
    // querying it here always threw (invalid uuid → integer), silently caught
    // below, so this dimension always fell back to the initial score=0.
    const r = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN status='paid' THEN total_amount ELSE 0 END),0)           AS revenue,
         COALESCE(SUM(CASE WHEN status='paid' AND created_at >= NOW()-INTERVAL '12 months'
                           THEN total_amount ELSE 0 END),0)                               AS revenue_12m,
         COALESCE(SUM(CASE WHEN status='paid' AND created_at >= NOW()-INTERVAL '24 months'
                           AND created_at < NOW()-INTERVAL '12 months'
                           THEN total_amount ELSE 0 END),0)                               AS revenue_prev_12m,
         COUNT(DISTINCT CASE WHEN status='paid' THEN id END)::int                        AS paid_count,
         COUNT(DISTINCT CASE WHEN status='paid' AND created_at >= NOW()-INTERVAL '12 months'
                             THEN id END)::int                                            AS orders_12m
       FROM invoices
       WHERE customer_id=$1`,
      [customerId]
    );
    const d = r.rows[0];
    // Booked sales orders count too (8 Dec 26). Customers whose business sits
    // on orders that are not invoiced yet (Tata Projects: 9 orders, 0 invoices)
    // scored 0 for revenue. Paid invoices win where they exist; orders fill in.
    const so = (await pool.query(
      `SELECT COALESCE(SUM(total_amount) FILTER (WHERE COALESCE(order_date, created_at::date) >= CURRENT_DATE - 365), 0) AS rev_12m,
              COALESCE(SUM(total_amount) FILTER (WHERE COALESCE(order_date, created_at::date) <  CURRENT_DATE - 365
                                                   AND COALESCE(order_date, created_at::date) >= CURRENT_DATE - 730), 0) AS rev_prev,
              COALESCE(SUM(total_amount), 0) AS rev_all,
              COUNT(*) FILTER (WHERE COALESCE(order_date, created_at::date) >= CURRENT_DATE - 365)::int AS n_12m,
              COUNT(*)::int AS n_all
         FROM sales_orders
        WHERE customer_id = $1 AND ${sqlSalesOrderBooked('order_status')}`,
      [customerId]
    )).rows[0];
    const rev12m   = Math.max(parseFloat(d.revenue_12m || 0), parseFloat(so.rev_12m || 0));
    const prevRev  = Math.max(parseFloat(d.revenue_prev_12m || 0), parseFloat(so.rev_prev || 0));
    const orders12 = Math.max(parseInt(d.orders_12m || 0), so.n_12m || 0);
    d.revenue    = Math.max(parseFloat(d.revenue || 0), parseFloat(so.rev_all || 0));
    d.paid_count = Math.max(parseInt(d.paid_count || 0), so.n_all || 0);

    details = {
      total_revenue:     parseFloat(d.revenue || 0),
      revenue_12m:       rev12m,
      revenue_prev_12m:  prevRev,
      orders_12m:        orders12,
      total_orders:      parseInt(d.paid_count || 0),
    };

    // Growth sub-score (0–12): is revenue growing?
    let growthScore = 0;
    if (rev12m > 0 && prevRev > 0) {
      const growthPct = ((rev12m - prevRev) / prevRev) * 100;
      growthScore = growthPct > 10 ? 12 : growthPct > 0 ? 9 : growthPct > -10 ? 5 : 0;
      details.revenue_growth_pct = Math.round(growthPct);
    } else if (rev12m > 0) {
      growthScore = 9; // new customer with revenue
    }

    // Order frequency sub-score (0–8)
    const freqScore = orders12 >= 6 ? 8 : orders12 >= 3 ? 6 : orders12 >= 1 ? 3 : 0;
    details.order_frequency_score = freqScore;

    score = growthScore + freqScore;
  } catch (_) {}

  return { score: Math.min(20, score), details };
}

// ─────────────────────────────────────────────────────────────────────────────
// DIMENSION 2: COLLECTION SCORE  (max 20)
// Evaluates: outstanding balance, payment delays, overdue invoices
// ─────────────────────────────────────────────────────────────────────────────
async function calcCollectionScore(customerId, companyId) {
  let score = 20;
  let details = {};

  try {
    // Same party_id (dead legacy int, always NULL) vs customer_id (live uuid FK)
    // drift as calcRevenueScore above — a thrown query here previously left
    // score at its initial value of 20 (a false "perfect" collection score for
    // every real customer, not a neutral default).
    const r = await pool.query(
      `SELECT
         COUNT(CASE WHEN status='overdue' THEN 1 END)::int                          AS overdue_count,
         COUNT(CASE WHEN status='overdue' AND created_at < NOW()-INTERVAL '90 days'
                    THEN 1 END)::int                                                 AS overdue_90d,
         COUNT(CASE WHEN status='overdue' AND created_at >= NOW()-INTERVAL '90 days'
                    AND created_at < NOW()-INTERVAL '60 days' THEN 1 END)::int      AS overdue_60d,
         COUNT(CASE WHEN status='overdue' AND created_at >= NOW()-INTERVAL '60 days'
                    AND created_at < NOW()-INTERVAL '30 days' THEN 1 END)::int      AS overdue_30d,
         COALESCE(SUM(CASE WHEN status IN ('overdue','pending') THEN total_amount ELSE 0 END),0) AS outstanding,
         COALESCE(ROUND(AVG(CASE WHEN status='paid' AND updated_at > created_at
                               THEN EXTRACT(EPOCH FROM (updated_at-created_at))/86400
                               END))::int, 0)                                       AS avg_days_to_pay
       FROM invoices WHERE customer_id=$1`,
      [customerId]
    );
    const d = r.rows[0];
    details = {
      overdue_count:    d.overdue_count,
      overdue_90d:      d.overdue_90d,
      overdue_60d:      d.overdue_60d,
      overdue_30d:      d.overdue_30d,
      outstanding:      parseFloat(d.outstanding),
      avg_days_to_pay:  d.avg_days_to_pay,
    };

    // Per spec 49F-4: penalty bands
    if (d.overdue_90d > 0)      score = 0;
    else if (d.overdue_60d > 0) score = 10;
    else if (d.overdue_30d > 0) score = 15;
    else                        score = 20;

    // Additional penalty for avg payment delay
    if (d.avg_days_to_pay > 90) score = Math.max(0, score - 5);
    else if (d.avg_days_to_pay > 60) score = Math.max(0, score - 3);
  } catch (_) {}

  return { score, details };
}

// ─────────────────────────────────────────────────────────────────────────────
// DIMENSION 3: PROFITABILITY / MARGIN SCORE  (max 15)
// Evaluates: customer margin, project margin, AMC margin
// ─────────────────────────────────────────────────────────────────────────────
async function calcMarginScore(customerId, companyId) {
  let score = 0;
  let details = {};

  try {
    // Project margin
    // projects has no customer_id column at all (only customer_name/client_name
    // free text) — this always threw "column does not exist", silently caught,
    // leaving score at its initial value of 0. Same name-bridge into parties
    // already used by calcQualityScore below.
    const r = await pool.query(
      `SELECT
         COALESCE(SUM(p.budget_amount),0) AS total_budget,
         COALESCE(SUM(p.actual_cost),0)   AS total_actual
       FROM projects p
       JOIN parties pt ON LOWER(pt.name) = LOWER(COALESCE(p.customer_name, p.client_name))
       WHERE pt.id=$1 AND p.deleted_at IS NULL AND p.status='completed'`,
      [customerId]
    );
    const d = r.rows[0];
    const budget = parseFloat(d.total_budget || 0);
    const actual = parseFloat(d.total_actual || 0);

    let marginPct = 0;
    if (budget > 0) {
      marginPct = ((budget - actual) / budget) * 100;
    }

    // AMC revenue vs cost proxy — if active AMC exists, assume positive margin
    let amcActive = 0;
    try {
      const amcR = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM amc_contracts WHERE customer_id=$1 AND status='active'`,
        [customerId]
      );
      amcActive = amcR.rows[0]?.cnt || 0;
    } catch (_) {}

    details = { margin_pct: Math.round(marginPct), project_budget: budget, project_actual: actual, amc_active: amcActive };

    // Per spec 49F-5
    if (marginPct > 25)      score = 15;
    else if (marginPct > 15) score = 10;
    else if (marginPct > 0)  score = 5;
    else if (budget === 0 && amcActive > 0) score = 8; // AMC-only customer, assume moderate margin
    else                     score = 0;
  } catch (_) {}

  return { score, details };
}

// ─────────────────────────────────────────────────────────────────────────────
// DIMENSION 4: PROJECT SUCCESS SCORE  (max 10)
// Evaluates: on-time delivery, delays, budget variance, schedule variance
// ─────────────────────────────────────────────────────────────────────────────
async function calcProjectScore(customerId, companyId) {
  let score = 0;
  let details = {};

  try {
    // Same missing-customer_id / name-bridge fix as calcMarginScore above.
    const r = await pool.query(
      `SELECT
         COUNT(*)::int                                                             AS total,
         COUNT(CASE WHEN p.status='completed' THEN 1 END)::int                   AS completed,
         -- actual_end_date never existed. The schema's planned date is
         -- baseline_end_date and end_date is the actual close, so "delayed" is
         -- a close that landed after the baseline. The old comparison silently
         -- killed this whole aggregate (42703), zeroing every delivery metric.
         COUNT(CASE WHEN p.status='completed' AND p.baseline_end_date IS NOT NULL
                    AND p.end_date > p.baseline_end_date THEN 1 END)::int        AS delayed,
         -- 'failed' is not a value projects.status can hold — projects_status_check
         -- permits planning | active | on_hold | completed | cancelled — so this
         -- metric has only ever counted CANCELLED projects while being labelled
         -- "failed". The impossible literal is removed rather than the alias
         -- renamed, because callers read the failed column and a cancelled
         -- project is what this system means by one. (Backticks avoided here:
         -- this SQL lives in a JS template literal and one would end it.)
         COUNT(CASE WHEN p.status = 'cancelled' THEN 1 END)::int                 AS failed,
         COUNT(CASE WHEN p.status='active' AND p.end_date IS NOT NULL
                    AND p.end_date < NOW() THEN 1 END)::int                      AS overdue_active
       FROM projects p
       JOIN parties pt ON LOWER(pt.name) = LOWER(COALESCE(p.customer_name, p.client_name))
       WHERE pt.id=$1 AND p.deleted_at IS NULL`,
      [customerId]
    );
    const d = r.rows[0];
    details = {
      total_projects:   d.total,
      completed:        d.completed,
      delayed:          d.delayed,
      failed:           d.failed,
      overdue_active:   d.overdue_active,
    };

    if (d.total === 0) {
      score = 7; // no projects = no delivery risk
    } else {
      const failedOrDelayed = d.failed + d.delayed + d.overdue_active;
      if (failedOrDelayed === 0)              score = 10; // Perfect delivery
      else if (failedOrDelayed <= 1)          score = 7;  // Minor delays
      else if (failedOrDelayed <= 3)          score = 3;  // Repeated delays
      else                                    score = 0;  // Failed projects
    }
  } catch (_) {}

  return { score, details };
}

// ─────────────────────────────────────────────────────────────────────────────
// DIMENSION 5: QUALITY SCORE  (max 10)
// Evaluates: NCR count, CAPA count, customer complaints
// ─────────────────────────────────────────────────────────────────────────────
async function calcQualityScore(customerId, companyId) {
  let score = 10;
  let details = {};

  try {
    // non_conformance_reports is a dead legacy twin with no customer_id column
    // at all (see [[project_crm_duplicate_table_families]]) — always threw
    // "column does not exist", silently caught below, so this dimension never
    // actually scored anything. The live table is ncr_reports, linked to a
    // customer only indirectly via project_id -> projects.customer_name (no
    // real customer FK exists on projects either) -> best-effort name match
    // into parties, the same bridge pattern used for vendors/CEO-dashboard
    // project-customer resolution elsewhere in this codebase.
    const r = await pool.query(
      `SELECT
         COUNT(*)::int                                                              AS total_ncrs,
         COUNT(CASE WHEN ncr.status != 'closed' THEN 1 END)::int                      AS open_ncrs,
         COUNT(CASE WHEN ncr.severity IN ('major','critical') THEN 1 END)::int        AS major_ncrs,
         COUNT(CASE WHEN ncr.created_at >= NOW()-INTERVAL '12 months' THEN 1 END)::int AS ncrs_12m
       FROM ncr_reports ncr
       JOIN projects p ON p.id = ncr.project_id
       JOIN parties pt ON LOWER(pt.name) = LOWER(COALESCE(p.customer_name, p.client_name))
       WHERE pt.id=$1`,
      [customerId]
    );
    const d = r.rows[0];

    let complaints = 0;
    try {
      // Same customerId (parties.id uuid) vs support_tickets.customer_id
      // (accounts.id integer) mismatch fixed in calcServiceScore below.
      const cr = await pool.query(
        `SELECT COUNT(*)::int AS cnt
         FROM support_tickets st
         LEFT JOIN contacts c ON c.id = st.contact_id
         LEFT JOIN accounts a ON a.id = c.account_id
         WHERE a.party_id=$1 AND st.priority IN ('high','critical')
         AND st.created_at >= NOW()-INTERVAL '12 months'`,
        [customerId]
      );
      complaints = cr.rows[0]?.cnt || 0;
    } catch (_) {}

    details = {
      total_ncrs:   d.total_ncrs,
      open_ncrs:    d.open_ncrs,
      major_ncrs:   d.major_ncrs,
      ncrs_12m:     d.ncrs_12m,
      complaints:   complaints,
    };

    // Per spec 49F-7
    if (d.major_ncrs > 2 || complaints > 5) score = 0;
    else if (d.ncrs_12m > 3 || d.open_ncrs > 2) score = 3;
    else if (d.ncrs_12m > 0 || complaints > 0) score = 7;
    else score = 10;
  } catch (_) {}

  return { score, details };
}

// ─────────────────────────────────────────────────────────────────────────────
// DIMENSION 6: SERVICE SCORE  (max 10)
// Evaluates: open tickets, closure time, satisfaction
// ─────────────────────────────────────────────────────────────────────────────
async function calcServiceScore(customerId, companyId) {
  let score = 0;
  let details = {};

  try {
    // customerId here is parties.id (uuid, see calculateAndStore's own
    // `SELECT name FROM parties WHERE id=$1` a few lines up) but
    // support_tickets.customer_id is an integer FK to accounts(id) — comparing
    // the two throws (uuid = integer), silently caught below, so this
    // dimension always scored via the empty-details fallback. Same
    // contact_id -> accounts.party_id bridge already used by
    // customer360.routes.js's ticket endpoints.
    const r = await pool.query(
      `SELECT
         COUNT(*)::int                                                                  AS total_tickets,
         COUNT(CASE WHEN st.status NOT IN ('resolved','closed') THEN 1 END)::int         AS open_tickets,
         COUNT(CASE WHEN st.status NOT IN ('resolved','closed')
                    AND st.priority = 'critical' THEN 1 END)::int                        AS critical_open,
         COALESCE(ROUND(AVG(CASE WHEN st.status IN ('resolved','closed') AND st.resolved_at IS NOT NULL
                               THEN EXTRACT(EPOCH FROM (st.resolved_at-st.created_at))/86400
                               END))::int, 0)                                         AS avg_resolution_days,
         COUNT(CASE WHEN st.status IN ('resolved','closed') THEN 1 END)::int             AS closed_tickets
       FROM support_tickets st
       LEFT JOIN contacts c ON c.id = st.contact_id
       LEFT JOIN accounts a ON a.id = c.account_id
       WHERE a.party_id=$1`,
      [customerId]
    );
    const d = r.rows[0];
    details = {
      total_tickets:        d.total_tickets,
      open_tickets:         d.open_tickets,
      critical_open:        d.critical_open,
      closed_tickets:       d.closed_tickets,
      avg_resolution_days:  d.avg_resolution_days,
    };

    const total = d.total_tickets;
    if (total === 0) {
      score = 8; // no issues raised = generally good, not perfect
    } else {
      const closeRate = total > 0 ? d.closed_tickets / total : 0;
      if (d.critical_open > 0)                  score = 0;
      else if (d.open_tickets > 5)              score = 3;
      else if (closeRate >= 0.9 && d.avg_resolution_days <= 7)  score = 10;
      else if (closeRate >= 0.75)               score = 7;
      else                                      score = 5;
    }
  } catch (_) {}

  return { score, details };
}

// ─────────────────────────────────────────────────────────────────────────────
// DIMENSION 7: AMC SCORE  (max 5)
// Evaluates: AMC active, renewal, revenue
// ─────────────────────────────────────────────────────────────────────────────
async function calcAMCScore(customerId, companyId) {
  let score = 0;
  let details = {};

  try {
    // 15 Dec 26: amc_contracts is THE AMC register and now carries the
    // customer (account_id; else the project's). Value = contract_value.
    const r = await pool.query(
      `SELECT
         COUNT(*)::int                                                                        AS total,
         COUNT(CASE WHEN ac.status='active' THEN 1 END)::int                                AS active,
         COUNT(CASE WHEN ac.status='expired' OR ac.end_date < CURRENT_DATE THEN 1 END)::int  AS expired,
         COUNT(CASE WHEN ac.status='active' AND ac.end_date BETWEEN NOW() AND NOW()+INTERVAL '90 days'
                    THEN 1 END)::int                                                         AS expiring_soon,
         COALESCE(SUM(CASE WHEN ac.status='active' THEN ac.contract_value ELSE 0 END),0)    AS active_revenue,
         COALESCE(SUM(ac.contract_value),0)                                                  AS total_revenue
       FROM amc_contracts ac
       LEFT JOIN projects p ON p.id = ac.project_id
       JOIN accounts a ON a.id = COALESCE(ac.account_id, p.account_id) AND a.deleted_at IS NULL
       WHERE a.party_id = $1 AND ac.deleted_at IS NULL
         AND ($2::int IS NULL OR ac.company_id = $2)`,
      [customerId, companyId ?? null]
    );
    const d = r.rows[0];
    details = {
      total:           d.total,
      active:          d.active,
      expired:         d.expired,
      expiring_soon:   d.expiring_soon,
      active_revenue:  parseFloat(d.active_revenue),
    };

    // Per spec 49F-9
    if (d.active > 0) score = 5;
    else if (d.expired > 0) score = 0;
    else score = 0; // no AMC history
  } catch (_) {}

  return { score, details };
}

// ─────────────────────────────────────────────────────────────────────────────
// DIMENSION 8: ENGAGEMENT SCORE  (max 5)
// Evaluates: meetings, visits, calls, emails, portal usage
// ─────────────────────────────────────────────────────────────────────────────
async function calcEngagementScore(customerId, companyId) {
  let score = 0;
  let details = {};

  try {
    // Customer visits (sales/pre-sales)
    let visits = 0;
    try {
      const r = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM customer_visits
         WHERE customer_id=$1 AND visit_date >= NOW()-INTERVAL '12 months'`,
        [customerId]
      );
      visits = r.rows[0]?.cnt || 0;
    } catch (_) {}

    // CRM e-mails. crm_emails.account_id is the MAILBOX the mail went out
    // from; the customer is crm_account_id (8 Dec 26) — the old join counted
    // e-mails whose mailbox id happened to equal this customer's account id.
    let emails = 0;
    try {
      const r = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM crm_emails ce
         JOIN accounts a ON a.id = ce.crm_account_id AND a.deleted_at IS NULL
         WHERE a.party_id=$1 AND ce.status IN ('sent','received')
           AND COALESCE(ce.sent_at, ce.received_at) >= NOW()-INTERVAL '12 months'`,
        [customerId]
      );
      emails = r.rows[0]?.cnt || 0;
    } catch (_) {}

    // CRM activities — logged on the customer itself, or on any of its
    // enquiries / deals / contacts (only the first counted before 8 Dec 26).
    let activities = 0;
    try {
      const r = await pool.query(
        `SELECT COUNT(DISTINCT ca.id)::int AS cnt
           FROM crm_activities ca
           JOIN accounts a ON a.party_id = $1 AND a.deleted_at IS NULL
          WHERE ca.deleted_at IS NULL
            AND ca.activity_type <> 'email'
            AND COALESCE(ca.status, 'completed') = 'completed'
            AND COALESCE(ca.activity_date, ca.created_at) >= NOW()-INTERVAL '12 months'
            AND (ca.account_id = a.id
                 OR ca.opportunity_id IN (SELECT id FROM opportunities WHERE account_id = a.id)
                 OR ca.lead_id IN (SELECT id FROM leads WHERE account_id = a.id)
                 OR ca.contact_id IN (SELECT id FROM contacts WHERE account_id = a.id))`,
        [customerId]
      );
      activities = r.rows[0]?.cnt || 0;
    } catch (_) {}

    const touchpoints = visits + emails + activities;
    details = { visits, emails, activities, total_touchpoints: touchpoints };

    // Per spec 49F-10
    if (touchpoints >= 10) score = 5;
    else if (touchpoints >= 4) score = 3;
    else score = 0;
  } catch (_) {}

  return { score, details };
}

// ─────────────────────────────────────────────────────────────────────────────
// DIMENSION 9: RISK SCORE  (max 5)
// Evaluates: payment risk, project risk, commercial risk, dependency risk
// ─────────────────────────────────────────────────────────────────────────────
async function calcRiskScore(customerId, companyId, collectionDetails, projectDetails, qualityDetails) {
  let score = 5;
  let details = {};
  let riskLevel = 'low';

  try {
    // Risk factors aggregated from other dimensions
    const paymentRisk     = collectionDetails?.overdue_90d > 0 ? 'critical'
                          : collectionDetails?.overdue_60d > 0 ? 'high'
                          : collectionDetails?.overdue_30d > 0 ? 'medium' : 'low';

    const projectRisk     = (projectDetails?.failed > 0 || projectDetails?.overdue_active > 2) ? 'high'
                          : (projectDetails?.delayed > 1 || projectDetails?.overdue_active > 0) ? 'medium' : 'low';

    const qualityRisk     = qualityDetails?.major_ncrs > 2 ? 'high'
                          : qualityDetails?.open_ncrs > 1 ? 'medium' : 'low';

    const riskLevels = [paymentRisk, projectRisk, qualityRisk];
    if (riskLevels.includes('critical'))     { score = 0; riskLevel = 'critical'; }
    else if (riskLevels.includes('high'))    { score = 1; riskLevel = 'high'; }
    else if (riskLevels.includes('medium'))  { score = 3; riskLevel = 'medium'; }
    else                                     { score = 5; riskLevel = 'low'; }

    details = { payment_risk: paymentRisk, project_risk: projectRisk, quality_risk: qualityRisk, composite: riskLevel };
  } catch (_) {}

  return { score, details, riskLevel };
}

// ─────────────────────────────────────────────────────────────────────────────
// MANIFEST SPECIAL MODEL  (49F-23)
// Additional context for HVDC, STATCOM, SST, Industrial Automation customers
// ─────────────────────────────────────────────────────────────────────────────
async function calcManifestMetrics(customerId) {
  const metrics = {
    fat_success_pct:           null,
    sat_success_pct:           null,
    commissioning_success_pct: null,
    warranty_claims_count:     0,
    amc_renewal_pct:           null,
  };

  try {
    const fat = await pool.query(
      // fat_reports never existed; the real table is fat_trackers, keyed on
      // project_id. customerId here is a parties.id, so the link runs
      // project -> opportunity -> account -> party.
      `SELECT COUNT(*)::int AS total,
              COUNT(CASE WHEN LOWER(ft.status) IN ('passed','completed','accepted') THEN 1 END)::int AS passed
       FROM fat_trackers ft
       JOIN projects p           ON p.id = ft.project_id AND p.deleted_at IS NULL
       LEFT JOIN opportunities o ON o.id = p.opportunity_id
       LEFT JOIN accounts a      ON a.id = o.account_id AND a.deleted_at IS NULL
       WHERE a.party_id = $1`,
      [customerId]
    );
    const f = fat.rows[0];
    if (f.total > 0) metrics.fat_success_pct = Math.round((f.passed / f.total) * 100);
  } catch (_) {}

  try {
    const sat = await pool.query(
      // sat_reports never existed; the real table is sat_trackers.
      `SELECT COUNT(*)::int AS total,
              COUNT(CASE WHEN LOWER(st.status) IN ('accepted','passed','completed') THEN 1 END)::int AS passed
       FROM sat_trackers st
       JOIN projects p           ON p.id = st.project_id AND p.deleted_at IS NULL
       LEFT JOIN opportunities o ON o.id = p.opportunity_id
       LEFT JOIN accounts a      ON a.id = o.account_id AND a.deleted_at IS NULL
       WHERE a.party_id = $1`,
      [customerId]
    );
    const s = sat.rows[0];
    if (s.total > 0) metrics.sat_success_pct = Math.round((s.passed / s.total) * 100);
  } catch (_) {}

  try {
    const comm = await pool.query(
      // The one commissioning record (15 Dec 26); accepted = certificate issued.
      `SELECT COUNT(*)::int AS total,
              COUNT(CASE WHEN cw.certificate_issued THEN 1 END)::int AS accepted
         FROM commissioning_workflows cw
         LEFT JOIN projects p ON p.id = cw.project_id
         JOIN accounts a ON a.id = COALESCE(cw.account_id, p.account_id) AND a.deleted_at IS NULL
        WHERE a.party_id = $1
          AND cw.status <> 'cancelled'`,
      [customerId]
    );
    const c = comm.rows[0];
    if (c.total > 0) metrics.commissioning_success_pct = Math.round((c.accepted / c.total) * 100);
  } catch (_) {}

  try {
    const wr = await pool.query(
      // warranty_register never existed. This metric counts CLAIMS, and
      // warranty_claims is the table that records them; it reaches the customer
      // through the warranty registration's sales order.
      `SELECT COUNT(*)::int AS cnt
         FROM warranty_claims wc
         JOIN warranty_registrations wr ON wr.id = wc.warranty_registration_id
         LEFT JOIN sales_orders so      ON so.id = wr.sales_order_id
        WHERE so.customer_id = $1`,
      [customerId]
    );
    metrics.warranty_claims_count = wr.rows[0]?.cnt || 0;
  } catch (_) {}

  try {
    const amc = await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(CASE WHEN status='active' THEN 1 END)::int AS active
       FROM amc_contracts WHERE customer_id=$1`,
      [customerId]
    );
    const a = amc.rows[0];
    if (a.total > 0) metrics.amc_renewal_pct = Math.round((a.active / a.total) * 100);
  } catch (_) {}

  return metrics;
}

// ─────────────────────────────────────────────────────────────────────────────
// HEALTH CLASSIFICATION  (49F-12)
// ─────────────────────────────────────────────────────────────────────────────
function classify(score) {
  if (score >= 90) return 'Excellent';
  if (score >= 75) return 'Good';
  if (score >= 50) return 'Watchlist';
  return 'Critical';
}

// ─────────────────────────────────────────────────────────────────────────────
// CUSTOMER SEGMENTATION  (49F-16)
// ─────────────────────────────────────────────────────────────────────────────
function determineSegment(score, revenueDetails) {
  const rev12m = revenueDetails?.revenue_12m || 0;
  const growthPct = revenueDetails?.revenue_growth_pct || 0;

  if (score >= 85 && rev12m >= 5_000_000)      return 'Strategic';
  if (score >= 75 && rev12m >= 1_000_000)       return 'Key Account';
  if (growthPct > 15 && score >= 50)            return 'Growth Account';
  if (score >= 50)                              return 'Standard Account';
  return 'At-Risk Account';
}

// ─────────────────────────────────────────────────────────────────────────────
// RISK PREDICTIONS  (49F-15)
// ─────────────────────────────────────────────────────────────────────────────
function buildRiskPredictions(scores, details) {
  const { revenue, collection, margin, project, quality, service, amc, risk } = details;
  return {
    revenue_loss_risk:
      (revenue.score <= 5 || (revenue.details?.revenue_12m || 0) === 0) ? 'critical' :
      revenue.score <= 10 ? 'high' : revenue.score <= 15 ? 'medium' : 'low',

    payment_default_risk:
      (collection.details?.overdue_90d || 0) > 0 ? 'critical' :
      (collection.details?.overdue_60d || 0) > 0 ? 'high' :
      (collection.details?.overdue_30d || 0) > 0 ? 'medium' : 'low',

    project_escalation_risk:
      (project.details?.failed || 0) > 0 || (project.details?.overdue_active || 0) > 2 ? 'high' :
      (project.details?.delayed || 0) > 1 ? 'medium' : 'low',

    service_escalation_risk:
      (service.details?.critical_open || 0) > 0 ? 'critical' :
      (service.details?.open_tickets || 0) > 5 ? 'high' :
      (service.details?.open_tickets || 0) > 2 ? 'medium' : 'low',

    amc_nonrenewal_risk:
      (amc.details?.expiring_soon || 0) > 0 && amc.score === 0 ? 'high' :
      (amc.details?.expiring_soon || 0) > 0 ? 'medium' :
      amc.score === 0 ? 'medium' : 'low',
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// EARLY WARNING ALERTS  (49F-14)
// ─────────────────────────────────────────────────────────────────────────────
function buildAlerts(customerId, customerName, companyId, scores, details, prevScore) {
  const alerts = [];

  // Revenue drop > 25%
  const growthPct = details.revenue.details?.revenue_growth_pct;
  if (growthPct !== undefined && growthPct < -25) {
    alerts.push({
      company_id:      companyId,
      customer_id:     customerId,
      customer_name:   customerName,
      alert_type:      'revenue_drop',
      alert_severity:  'critical',
      alert_title:     'Revenue Drop Alert',
      alert_message:   `Revenue dropped ${Math.abs(growthPct)}% vs prior year`,
      metric_value:    growthPct,
      threshold_value: -25,
    });
  }

  // Outstanding > 90 days
  if ((details.collection.details?.overdue_90d || 0) > 0) {
    alerts.push({
      company_id:      companyId,
      customer_id:     customerId,
      customer_name:   customerName,
      alert_type:      'overdue_90',
      alert_severity:  'critical',
      alert_title:     'Payment Overdue >90 Days',
      alert_message:   `${details.collection.details.overdue_90d} invoice(s) overdue by 90+ days`,
      metric_value:    details.collection.details.overdue_90d,
      threshold_value: 0,
    });
  }

  // Margin < 10%
  if ((details.margin.details?.margin_pct || 100) < 10 && (details.margin.details?.project_budget || 0) > 0) {
    alerts.push({
      company_id:      companyId,
      customer_id:     customerId,
      customer_name:   customerName,
      alert_type:      'low_margin',
      alert_severity:  'warning',
      alert_title:     'Low Project Margin',
      alert_message:   `Project margin at ${details.margin.details.margin_pct}% (threshold: 10%)`,
      metric_value:    details.margin.details.margin_pct,
      threshold_value: 10,
    });
  }

  // Repeated NCR
  if ((details.quality.details?.ncrs_12m || 0) > 3) {
    alerts.push({
      company_id:      companyId,
      customer_id:     customerId,
      customer_name:   customerName,
      alert_type:      'repeated_ncr',
      alert_severity:  'warning',
      alert_title:     'Repeated Quality NCRs',
      alert_message:   `${details.quality.details.ncrs_12m} NCRs raised in last 12 months`,
      metric_value:    details.quality.details.ncrs_12m,
      threshold_value: 3,
    });
  }

  // Repeated delays
  if ((details.project.details?.delayed || 0) + (details.project.details?.overdue_active || 0) > 2) {
    alerts.push({
      company_id:      companyId,
      customer_id:     customerId,
      customer_name:   customerName,
      alert_type:      'repeated_delays',
      alert_severity:  'warning',
      alert_title:     'Repeated Project Delays',
      alert_message:   `${details.project.details.delayed + details.project.details.overdue_active} projects delayed`,
      metric_value:    details.project.details.delayed + details.project.details.overdue_active,
      threshold_value: 2,
    });
  }

  // AMC expired
  if ((details.amc.details?.expired || 0) > 0 && (details.amc.details?.active || 0) === 0) {
    alerts.push({
      company_id:      companyId,
      customer_id:     customerId,
      customer_name:   customerName,
      alert_type:      'amc_expired',
      alert_severity:  'warning',
      alert_title:     'AMC Contract Expired',
      alert_message:   `${details.amc.details.expired} AMC contract(s) expired, no active coverage`,
      metric_value:    details.amc.details.expired,
      threshold_value: 0,
    });
  }

  // Score drop
  if (prevScore !== null && prevScore - scores.total > 15) {
    alerts.push({
      company_id:      companyId,
      customer_id:     customerId,
      customer_name:   customerName,
      alert_type:      'score_drop',
      alert_severity:  'critical',
      alert_title:     'Customer Health Deteriorating',
      alert_message:   `Health score dropped from ${prevScore} to ${scores.total} this month`,
      metric_value:    scores.total,
      threshold_value: prevScore,
    });
  }

  return alerts;
}

// ─────────────────────────────────────────────────────────────────────────────
// PRIMARY: Calculate & persist health score for one customer (49F-2)
// ─────────────────────────────────────────────────────────────────────────────
export async function calculateAndStore(customerId, companyId) {
  const cacheKey = `health_${customerId}_${companyId}`;

  // Fetch customer name
  let customerName = '';
  try {
    const r = await pool.query('SELECT name FROM parties WHERE id=$1', [customerId]);
    customerName = r.rows[0]?.name || '';
  } catch (_) {}

  // Previous score for delta detection
  let prevScore = null;
  try {
    const prev = await pool.query(
      'SELECT health_score FROM customer_health_scores WHERE customer_id=$1 AND company_id=$2',
      [customerId, companyId]
    );
    if (prev.rows.length) prevScore = prev.rows[0].health_score;
  } catch (_) {}

  // Run all 9 dimensions in parallel
  const [revenue, collection, margin, project, quality, service, amc, engagement] = await Promise.all([
    calcRevenueScore(customerId, companyId),
    calcCollectionScore(customerId, companyId),
    calcMarginScore(customerId, companyId),
    calcProjectScore(customerId, companyId),
    calcQualityScore(customerId, companyId),
    calcServiceScore(customerId, companyId),
    calcAMCScore(customerId, companyId),
    calcEngagementScore(customerId, companyId),
  ]);

  const riskDim = await calcRiskScore(
    customerId, companyId,
    collection.details, project.details, quality.details
  );
  const manifestMetrics = await calcManifestMetrics(customerId);

  const dimensions = { revenue, collection, margin, project, quality, service, amc, engagement, risk: riskDim };

  const total = revenue.score + collection.score + margin.score + project.score +
                quality.score + service.score + amc.score + engagement.score + riskDim.score;

  // A customer with nothing to judge — no order, invoice, quotation, deal or
  // ticket — is 'No history', not 'Watchlist' (8 Dec 26: the dimensions that
  // start from full marks gave every such customer exactly 50).
  let hasHistory = true;
  try {
    const { rows: [h] } = await pool.query(
      `SELECT (EXISTS (SELECT 1 FROM sales_orders WHERE customer_id = $1)
            OR EXISTS (SELECT 1 FROM invoices     WHERE customer_id = $1)
            OR EXISTS (SELECT 1 FROM quotations   WHERE customer_id = $1)
            OR EXISTS (SELECT 1 FROM opportunities o JOIN accounts a ON a.id = o.account_id
                        WHERE a.party_id = $1 AND o.deleted_at IS NULL)) AS any`,
      [customerId]);
    hasHistory = !!h?.any;
  } catch (_) {}
  const status   = hasHistory ? classify(total) : 'No history';
  const segment  = determineSegment(total, revenue.details);
  const risks    = buildRiskPredictions(
    { revenue: revenue.score, collection: collection.score },
    dimensions
  );
  const alerts   = hasHistory ? buildAlerts(customerId, customerName, companyId, { total }, dimensions, prevScore) : [];

  // Upsert health score
  try {
    await pool.query(
      `INSERT INTO customer_health_scores
         (company_id, customer_id, customer_name, health_score, health_status, segment,
          revenue_score, collection_score, margin_score, project_score,
          quality_score, service_score, amc_score, engagement_score, risk_score,
          revenue_loss_risk, payment_default_risk, project_escalation_risk,
          service_escalation_risk, amc_nonrenewal_risk,
          fat_success_pct, sat_success_pct, commissioning_success_pct,
          warranty_claims_count, amc_renewal_pct, calculated_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
               $21,$22,$23,$24,$25,NOW(),NOW())
       ON CONFLICT (company_id, customer_id) DO UPDATE SET
         customer_name=EXCLUDED.customer_name, health_score=EXCLUDED.health_score,
         health_status=EXCLUDED.health_status, segment=EXCLUDED.segment,
         revenue_score=EXCLUDED.revenue_score, collection_score=EXCLUDED.collection_score,
         margin_score=EXCLUDED.margin_score, project_score=EXCLUDED.project_score,
         quality_score=EXCLUDED.quality_score, service_score=EXCLUDED.service_score,
         amc_score=EXCLUDED.amc_score, engagement_score=EXCLUDED.engagement_score,
         risk_score=EXCLUDED.risk_score,
         revenue_loss_risk=EXCLUDED.revenue_loss_risk,
         payment_default_risk=EXCLUDED.payment_default_risk,
         project_escalation_risk=EXCLUDED.project_escalation_risk,
         service_escalation_risk=EXCLUDED.service_escalation_risk,
         amc_nonrenewal_risk=EXCLUDED.amc_nonrenewal_risk,
         fat_success_pct=EXCLUDED.fat_success_pct,
         sat_success_pct=EXCLUDED.sat_success_pct,
         commissioning_success_pct=EXCLUDED.commissioning_success_pct,
         warranty_claims_count=EXCLUDED.warranty_claims_count,
         amc_renewal_pct=EXCLUDED.amc_renewal_pct,
         calculated_at=NOW(), updated_at=NOW()`,
      [
        companyId, customerId, customerName, total, status, segment,
        revenue.score, collection.score, margin.score, project.score,
        quality.score, service.score, amc.score, engagement.score, riskDim.score,
        risks.revenue_loss_risk, risks.payment_default_risk, risks.project_escalation_risk,
        risks.service_escalation_risk, risks.amc_nonrenewal_risk,
        manifestMetrics.fat_success_pct, manifestMetrics.sat_success_pct,
        manifestMetrics.commissioning_success_pct, manifestMetrics.warranty_claims_count,
        manifestMetrics.amc_renewal_pct,
      ]
    );
  } catch (e) {
    console.error('[customerHealth] upsert error:', e.message);
  }

  // Store month-end snapshot
  try {
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    await pool.query(
      `INSERT INTO customer_health_history
         (company_id, customer_id, snapshot_month, health_score, health_status,
          revenue_score, collection_score, margin_score, project_score,
          quality_score, service_score, amc_score, engagement_score, risk_score,
          score_delta, trend_direction)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (company_id, customer_id, snapshot_month) DO UPDATE SET
         health_score=EXCLUDED.health_score, health_status=EXCLUDED.health_status,
         revenue_score=EXCLUDED.revenue_score, collection_score=EXCLUDED.collection_score,
         margin_score=EXCLUDED.margin_score, project_score=EXCLUDED.project_score,
         quality_score=EXCLUDED.quality_score, service_score=EXCLUDED.service_score,
         amc_score=EXCLUDED.amc_score, engagement_score=EXCLUDED.engagement_score,
         risk_score=EXCLUDED.risk_score, score_delta=EXCLUDED.score_delta,
         trend_direction=EXCLUDED.trend_direction`,
      [
        companyId, customerId, monthStart.toISOString().split('T')[0],
        total, status,
        revenue.score, collection.score, margin.score, project.score,
        quality.score, service.score, amc.score, engagement.score, riskDim.score,
        prevScore !== null ? total - prevScore : null,
        prevScore === null ? 'stable' : total > prevScore ? 'up' : total < prevScore ? 'down' : 'stable',
      ]
    );
  } catch (_) {}

  // An open alert whose condition no longer holds is closed (8 Dec 26): an
  // overdue-payment alert stayed open after the invoice was paid or removed.
  try {
    await pool.query(
      `UPDATE customer_health_alerts
          SET is_resolved = TRUE, resolved_at = NOW()
        WHERE company_id = $1 AND customer_id = $2 AND is_resolved = FALSE
          AND NOT (alert_type = ANY($3::text[]))`,
      [companyId, customerId, alerts.map(a => a.alert_type)]
    );
  } catch (_) {}

  // Persist new alerts — one open alert per customer and type. The old guard
  // looked back only 7 days, so a standing condition raised a fresh copy every
  // week (9 copies each for three customers by 8 Dec 26).
  for (const alert of alerts) {
    try {
      await pool.query(
        `INSERT INTO customer_health_alerts
           (company_id, customer_id, customer_name, alert_type, alert_severity,
            alert_title, alert_message, metric_value, threshold_value)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9
         WHERE NOT EXISTS (
           SELECT 1 FROM customer_health_alerts
           WHERE company_id=$1 AND customer_id=$2 AND alert_type=$4
             AND is_resolved=FALSE
         )`,
        [
          alert.company_id, alert.customer_id, alert.customer_name,
          alert.alert_type, alert.alert_severity, alert.alert_title,
          alert.alert_message, alert.metric_value, alert.threshold_value,
        ]
      );
    } catch (_) {}
  }

  invalidateCache(customerId, companyId);

  const result = {
    customer_id:   customerId,
    customer_name: customerName,
    company_id:    companyId,
    health_score:  total,
    health_status: status,
    segment,
    scores: {
      revenue:    revenue.score,
      collection: collection.score,
      margin:     margin.score,
      project:    project.score,
      quality:    quality.score,
      service:    service.score,
      amc:        amc.score,
      engagement: engagement.score,
      risk:       riskDim.score,
    },
    details: dimensions,
    risks,
    manifest: manifestMetrics,
    alerts_raised: alerts.length,
    calculated_at: new Date().toISOString(),
  };

  cacheSet(cacheKey, result, 300_000);
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// GET stored health score (fast — reads from DB, no recalculation)
// ─────────────────────────────────────────────────────────────────────────────
export async function getStoredHealth(customerId, companyId) {
  try {
    const r = await pool.query(
      `SELECT *, EXTRACT(EPOCH FROM (NOW()-calculated_at))/60 AS age_minutes
       FROM customer_health_scores
       WHERE customer_id=$1 AND company_id=$2`,
      [customerId, companyId]
    );
    if (!r.rows.length) return null;
    return r.rows[0];
  } catch (_) { return null; }
}

// ─────────────────────────────────────────────────────────────────────────────
// 12-MONTH TREND  (49F-13, 49F-24)
// ─────────────────────────────────────────────────────────────────────────────
export async function getHealthTrend(customerId, companyId) {
  try {
    const r = await pool.query(
      `SELECT snapshot_month, health_score, health_status,
              revenue_score, collection_score, margin_score,
              project_score, quality_score, service_score,
              amc_score, engagement_score, risk_score,
              score_delta, trend_direction
       FROM customer_health_history
       WHERE customer_id=$1 AND company_id=$2
       ORDER BY snapshot_month DESC LIMIT 12`,
      [customerId, companyId]
    );
    return r.rows.reverse();
  } catch (_) { return []; }
}

// ─────────────────────────────────────────────────────────────────────────────
// CEO DASHBOARD  (49F-18) — distribution + aggregates
// ─────────────────────────────────────────────────────────────────────────────
export async function getCEODashboard(companyId) {
  const cacheKey = `dashboard_${companyId}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  let distribution = { Excellent: 0, Good: 0, Watchlist: 0, Critical: 0, 'No history': 0 };
  let customers = [];

  try {
    const r = await pool.query(
      `SELECT chs.*, p.name AS customer_name, p.city, p.state
       FROM customer_health_scores chs
       JOIN parties p ON p.id = chs.customer_id
       WHERE chs.company_id=$1
       ORDER BY chs.health_score DESC`,
      [companyId]
    );
    customers = r.rows;
    customers.forEach(c => {
      if (distribution[c.health_status] !== undefined) distribution[c.health_status]++;
    });
  } catch (_) {}

  // Health trend for last 6 months (aggregate)
  let trend = [];
  try {
    const r = await pool.query(
      `SELECT TO_CHAR(snapshot_month,'Mon YY') AS month,
              snapshot_month,
              ROUND(AVG(health_score))::int AS avg_score,
              COUNT(CASE WHEN health_status='Excellent' THEN 1 END)::int AS excellent,
              COUNT(CASE WHEN health_status='Good' THEN 1 END)::int AS good,
              COUNT(CASE WHEN health_status='Watchlist' THEN 1 END)::int AS watchlist,
              COUNT(CASE WHEN health_status='Critical' THEN 1 END)::int AS critical
       FROM customer_health_history
       WHERE company_id=$1 AND snapshot_month >= NOW()-INTERVAL '12 months'
       GROUP BY snapshot_month ORDER BY snapshot_month`,
      [companyId]
    );
    trend = r.rows;
  } catch (_) {}

  const result = {
    distribution,
    total_customers:      customers.length,
    excellent_customers:  customers.filter(c => c.health_status === 'Excellent'),
    good_customers:       customers.filter(c => c.health_status === 'Good'),
    watchlist_customers:  customers.filter(c => c.health_status === 'Watchlist'),
    critical_customers:   customers.filter(c => c.health_status === 'Critical'),
    no_history_customers: customers.filter(c => c.health_status === 'No history'),
    all_customers:        customers,
    trend,
    generated_at:         new Date().toISOString(),
  };

  cacheSet(cacheKey, result, 120_000);
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// SALES DASHBOARD  (49F-19)
// ─────────────────────────────────────────────────────────────────────────────
export async function getSalesDashboard(companyId) {
  try {
    const r = await pool.query(
      `SELECT chs.customer_id, chs.health_score, chs.health_status, chs.segment,
              chs.revenue_score, chs.collection_score, chs.amc_score,
              chs.revenue_loss_risk, chs.amc_nonrenewal_risk,
              chs.amc_score, chs.fat_success_pct, chs.sat_success_pct,
              p.name AS customer_name, p.city, p.state,
              (SELECT end_date FROM amc_contracts
               WHERE customer_id=chs.customer_id AND status='active'
               ORDER BY end_date ASC LIMIT 1) AS amc_expiry
       FROM customer_health_scores chs
       JOIN parties p ON p.id=chs.customer_id
       WHERE chs.company_id=$1
       ORDER BY chs.health_score ASC`,
      [companyId]
    );

    const all = r.rows;
    return {
      needs_attention:   all.filter(c => c.health_status === 'Watchlist'),
      at_risk:           all.filter(c => c.health_status === 'Critical'),
      growing:           all.filter(c => c.revenue_loss_risk === 'low' && c.health_score >= 75),
      upcoming_renewals: all.filter(c => {
        if (!c.amc_expiry) return false;
        const diff = (new Date(c.amc_expiry) - Date.now()) / 86400000;
        return diff >= 0 && diff <= 90;
      }),
      total_customers:   all.length,
    };
  } catch (_) { return {}; }
}

// ─────────────────────────────────────────────────────────────────────────────
// SERVICE DASHBOARD  (49F-20)
// ─────────────────────────────────────────────────────────────────────────────
export async function getServiceDashboard(companyId) {
  try {
    const r = await pool.query(
      `SELECT chs.customer_id, chs.health_score, chs.health_status,
              chs.service_score, chs.quality_score, chs.service_escalation_risk,
              p.name AS customer_name, p.city,
              (SELECT COUNT(*)::int FROM support_tickets st
               LEFT JOIN contacts c ON c.id = st.contact_id
               LEFT JOIN accounts a ON a.id = c.account_id
               WHERE a.party_id=chs.customer_id AND st.status NOT IN ('resolved','closed')
               AND st.priority='critical') AS critical_open_tickets,
              (SELECT COUNT(*)::int FROM support_tickets st
               LEFT JOIN contacts c ON c.id = st.contact_id
               LEFT JOIN accounts a ON a.id = c.account_id
               WHERE a.party_id=chs.customer_id AND st.status NOT IN ('resolved','closed')) AS open_tickets
       FROM customer_health_scores chs
       JOIN parties p ON p.id=chs.customer_id
       WHERE chs.company_id=$1
       ORDER BY chs.service_score ASC`,
      [companyId]
    );
    const all = r.rows;
    return {
      open_escalations:      all.filter(c => c.critical_open_tickets > 0),
      repeated_complaints:   all.filter(c => c.quality_score <= 3),
      low_satisfaction:      all.filter(c => c.service_score <= 3),
      total_customers:       all.length,
    };
  } catch (_) { return {}; }
}

// ─────────────────────────────────────────────────────────────────────────────
// FINANCE DASHBOARD  (49F-21)
// ─────────────────────────────────────────────────────────────────────────────
export async function getFinanceDashboard(companyId) {
  try {
    const r = await pool.query(
      `SELECT chs.customer_id, chs.health_score, chs.health_status,
              chs.collection_score, chs.margin_score, chs.payment_default_risk,
              p.name AS customer_name, p.city,
              (SELECT COALESCE(SUM(total_amount),0) FROM invoices
               WHERE customer_id=chs.customer_id AND status IN ('overdue','pending')) AS outstanding,
              (SELECT COUNT(*)::int FROM invoices
               WHERE customer_id=chs.customer_id AND status='overdue'
               AND created_at < NOW()-INTERVAL '90 days') AS overdue_90d
       FROM customer_health_scores chs
       JOIN parties p ON p.id=chs.customer_id
       WHERE chs.company_id=$1
       ORDER BY chs.collection_score ASC`,
      [companyId]
    );
    const all = r.rows;
    return {
      high_outstanding:    all.filter(c => parseFloat(c.outstanding) > 100000),
      payment_delays:      all.filter(c => c.collection_score < 15),
      collection_risk:     all.filter(c => c.payment_default_risk !== 'low'),
      overdue_90d:         all.filter(c => c.overdue_90d > 0),
      total_customers:     all.length,
    };
  } catch (_) { return {}; }
}

// ─────────────────────────────────────────────────────────────────────────────
// PROJECT DASHBOARD  (49F-22)
// ─────────────────────────────────────────────────────────────────────────────
export async function getProjectDashboard(companyId) {
  try {
    const r = await pool.query(
      `SELECT chs.customer_id, chs.health_score, chs.health_status,
              chs.project_score, chs.project_escalation_risk,
              chs.fat_success_pct, chs.sat_success_pct, chs.commissioning_success_pct,
              p.name AS customer_name, p.city,
              (SELECT COUNT(*)::int FROM projects pr
               WHERE LOWER(COALESCE(pr.customer_name, pr.client_name))=LOWER(p.name) AND pr.deleted_at IS NULL
               AND pr.status='active' AND pr.end_date IS NOT NULL AND pr.end_date < NOW()) AS overdue_projects,
              (SELECT COUNT(*)::int FROM projects pr
               WHERE LOWER(COALESCE(pr.customer_name, pr.client_name))=LOWER(p.name) AND pr.deleted_at IS NULL
               AND pr.status='active') AS active_projects
       FROM customer_health_scores chs
       JOIN parties p ON p.id=chs.customer_id
       WHERE chs.company_id=$1
       ORDER BY chs.project_score ASC`,
      [companyId]
    );
    const all = r.rows;
    return {
      delayed_projects:   all.filter(c => c.overdue_projects > 0),
      cost_overruns:      all.filter(c => c.project_score <= 3 && c.active_projects > 0),
      escalation_risk:    all.filter(c => c.project_escalation_risk !== 'low'),
      total_customers:    all.length,
    };
  } catch (_) { return {}; }
}

// ─────────────────────────────────────────────────────────────────────────────
// EARLY WARNINGS  (49F-14)
// ─────────────────────────────────────────────────────────────────────────────
export async function getActiveAlerts(companyId) {
  const cacheKey = `alerts_${companyId}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  try {
    const r = await pool.query(
      `SELECT * FROM customer_health_alerts
       WHERE company_id=$1 AND is_resolved=FALSE
       ORDER BY triggered_at DESC LIMIT 200`,
      [companyId]
    );
    const result = r.rows;
    cacheSet(cacheKey, result, 60_000);
    return result;
  } catch (_) { return []; }
}

// ─────────────────────────────────────────────────────────────────────────────
// BULK RECALCULATE — all customers for a company (nightly job)
// ─────────────────────────────────────────────────────────────────────────────
export async function recalculateAll(companyId) {
  let customers = [];
  try {
    // parties.type doesn't exist (real column is party_type) and the company
    // filter was a "first company in the table" subquery instead of an actual
    // scope — both always failed silently (parties.company_id does exist
    // directly, the "if company_id not on parties" comment below was stale).
    const r = await pool.query(
      `SELECT DISTINCT p.id FROM parties p
       WHERE (LOWER(p.party_type)='customer' OR p.party_type IS NULL)
       AND p.company_id = $1
       ORDER BY p.id`,
      [companyId]
    );
    customers = r.rows;
  } catch (_) {}

  // Fallback: customers only reachable via an invoice (e.g. party_type unset).
  // invoices.customer_id is the live uuid FK — invoices.party_id is a separate,
  // dead legacy integer column that's always NULL (same drift fixed in the
  // scoring dimensions above).
  if (customers.length === 0) {
    try {
      const r = await pool.query(
        `SELECT DISTINCT customer_id AS id FROM invoices
         WHERE company_id=$1 AND customer_id IS NOT NULL`,
        [companyId]
      );
      customers = r.rows;
    } catch (_) {}
  }

  let processed = 0;
  for (const c of customers) {
    try {
      await calculateAndStore(c.id, companyId);
      processed++;
    } catch (_) {}
  }

  return { processed, total: customers.length };
}
