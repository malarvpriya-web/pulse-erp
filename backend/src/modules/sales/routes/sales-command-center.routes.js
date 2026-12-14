import express from 'express';
import pool from '../../../config/db.js';
import { verifyToken, requirePermission, permissionFor, rolesOf } from '../../../middlewares/auth.middleware.js';
import { incentiveReport } from '../services/salesIncentive.service.js';
import { companyOf } from '../../../shared/scope.js';
import { softFail } from '../../../shared/softFail.js';
import salesTargetsRepository from '../repositories/salesTargets.repository.js';
import { sqlSalesOrderCounted, sqlOpportunityOpen, sqlOpportunityWon, sqlOpportunityLost } from '../../../shared/statusSets.js';

const router = express.Router();
router.use(verifyToken);

const cid = req => companyOf(req);
const pct = (n, d) => d > 0 ? parseFloat(((n / d) * 100).toFixed(1)) : 0;
const fmtNum = v => parseFloat(v || 0);

/**
 * Money that may never have been measured.
 *
 * `margin_amount` lives on the OPPORTUNITY behind the quotation behind the
 * order, so every margin figure on these endpoints depends on that chain
 * holding. It mostly doesn't — only 1 of 9 quotations carries an
 * `opportunity_id` — so `SUM(...)` comes back NULL, and `COALESCE(..., 0)`
 * published "₹0 margin, 0.0%" as if someone had measured it and found zero.
 * §132 flagged this as a data pass; it is a reporting defect. NULL now travels
 * all the way to the UI, which renders an em dash.
 */
const orNull = v => (v === null || v === undefined ? null : parseFloat(v));

// The page's FY selector used to reach only /summary, /salesperson-scorecard and
// /team-targets: the Customers, Products and Lost Deals tabs ignored it and
// silently reported all-time figures under whichever FY the header showed.
// `fy_year` is the FY START year — 2026 means 1 Apr 2026 – 31 Mar 2027.
function fyWindow(req) {
  const now = new Date();
  const currentFy = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const parsed = parseInt(req.query.fy_year, 10);
  const fyStart = Number.isInteger(parsed) && parsed >= 2000 && parsed <= 2100 ? parsed : currentFy;
  return {
    fyStart,
    fyFrom: `${fyStart}-04-01`,
    fyTo:   `${fyStart + 1}-03-31`,
    label:  `FY ${fyStart}-${String(fyStart + 1).slice(2)}`,
  };
}

// ── CEO Summary KPIs ──────────────────────────────────────────────────────────

router.get('/summary', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const company = cid(req);
    const { fyStart, fyFrom, fyTo } = fyWindow(req);

    // One rule for target vs achieved (9 Dec 26). Command Center, Sales Targets
    // and Forecasts each used to measure differently (GST in or out, order date
    // or record date, calendar or financial year) and showed three answers. The
    // target and achievement now come from the Targets page's own calculation
    // (salesTargets.repository getStats: the company target if one is set, else
    // the personal targets added up); revenue is every order that counts as a
    // sale (SALES_ORDER_COUNTED), before GST, by order date, in the FY.
    // Every count on this card is for the chosen year too — they were all-time.
    // No .catch(): these are the headline numbers; a failure is an error, not ₹0.
    const [targetStats, ordersR, forecastR, funnelR, winlostR] = await Promise.all([
      salesTargetsRepository.getStats({ period_type: 'annual', period_year: fyStart }, company),
      pool.query(
        `SELECT COALESCE(SUM(COALESCE(subtotal, total_amount, 0)),0) AS achieved_revenue,
                COUNT(*)::int AS achieved_orders,
                SUM((SELECT o2.margin_amount FROM quotations q2 JOIN opportunities o2 ON o2.id = q2.opportunity_id WHERE q2.id = sales_orders.quotation_id)) AS achieved_margin,
                COUNT((SELECT o2.margin_amount FROM quotations q2 JOIN opportunities o2 ON o2.id = q2.opportunity_id WHERE q2.id = sales_orders.quotation_id))::int AS margin_traceable_orders
         FROM sales_orders
         WHERE deleted_at IS NULL
           AND ${sqlSalesOrderCounted('order_status')}
           AND order_date BETWEEN $1 AND $2
           AND ($3::int IS NULL OR company_id=$3)`,
        [fyFrom, fyTo, company]),
      // Open pipeline is "now", not a year: weighted and gross.
      pool.query(
        `SELECT COALESCE(SUM(expected_value * probability_percentage / 100.0),0) AS forecast_value,
                COALESCE(SUM(expected_value),0) AS pipeline_value,
                COUNT(*) AS open_count
         FROM opportunities
         WHERE deleted_at IS NULL AND ${sqlOpportunityOpen('stage')}
           AND ($1::int IS NULL OR company_id=$1)`,
        [company]),
      pool.query(
        `SELECT
           (SELECT COUNT(*) FROM leads WHERE ($1::int IS NULL OR company_id=$1) AND created_at::date BETWEEN $2 AND $3) AS leads,
           (SELECT COUNT(*) FROM opportunities WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id=$1) AND created_at::date BETWEEN $2 AND $3) AS opportunities,
           (SELECT COUNT(*) FROM quotations WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id=$1) AND COALESCE(quotation_date, created_at::date) BETWEEN $2 AND $3) AS quotations,
           (SELECT COUNT(*) FROM sales_orders WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id=$1) AND order_date BETWEEN $2 AND $3) AS orders`,
        [company, fyFrom, fyTo]),
      // Deals closed in the year (closed date, else won date, else last change).
      pool.query(
        `SELECT COUNT(*) FILTER (WHERE ${sqlOpportunityWon('stage')})  AS won,
                COUNT(*) FILTER (WHERE ${sqlOpportunityLost('stage')}) AS lost
         FROM opportunities
         WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id=$1)
           AND COALESCE(closed_date, order_won_date, updated_at::date) BETWEEN $2 AND $3`,
        [company, fyFrom, fyTo]),
    ]);

    const o  = ordersR.rows[0];
    const f  = forecastR.rows[0];
    const fn = funnelR.rows[0];
    const wl = winlostR.rows[0];

    const totalTarget    = fmtNum(targetStats.total_target);
    const targetAchieved = fmtNum(targetStats.total_achieved);
    const achievedRev    = fmtNum(o.achieved_revenue);
    const won            = parseInt(wl.won || 0);
    const lost           = parseInt(wl.lost || 0);

    res.json({
      fy_year: fyStart,
      total_target:         totalTarget,
      // Against the target: the Targets page's figure (equal to revenue when a
      // company target is set; the personal targets' own orders otherwise).
      target_achieved:      targetAchieved,
      achieved_revenue:     achievedRev,
      achieved_orders:      parseInt(o.achieved_orders || 0),
      achieved_margin:      orNull(o.achieved_margin),
      // How many of the booked orders could be traced to an opportunity at all.
      // Without it, a null margin is indistinguishable from a missing feature.
      margin_traceable_orders: parseInt(o.margin_traceable_orders || 0),
      achievement_pct:      pct(targetAchieved, totalTarget),
      gap_value:            Math.max(0, totalTarget - targetAchieved),
      gap_pct:              totalTarget > 0 ? Math.max(0, parseFloat((100 - pct(targetAchieved, totalTarget)).toFixed(1))) : 0,
      forecast_value:       fmtNum(f.forecast_value),
      pipeline_value:       fmtNum(f.pipeline_value),
      open_opportunities:   parseInt(f.open_count || 0),
      win_rate:             won + lost > 0 ? pct(won, won + lost) : null,
      won_deals:            won,
      lost_deals:           lost,
      total_leads:          parseInt(fn.leads || 0),
      total_opportunities:  parseInt(fn.opportunities || 0),
      total_quotations:     parseInt(fn.quotations || 0),
      total_orders:         parseInt(fn.orders || 0),
      basis: 'Orders confirmed onwards, value before GST, by order date, FY April–March',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Product Line Analytics ────────────────────────────────────────────────────
router.get('/product-analytics', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const company = cid(req);
    const { fyStart, fyFrom, fyTo } = fyWindow(req);

    const [oppByLine, ordersByLine, quotasByLine] = await Promise.all([
      pool.query(
        // Won/lost are activity and follow the FY window; open pipeline is a
        // point-in-time backlog and deliberately does not.
        `SELECT
           COALESCE(NULLIF(TRIM(product_line),''), 'Unclassified') AS product_line,
           COUNT(*)::int AS total,
           COUNT(CASE WHEN LOWER(stage)='won' THEN 1 END)::int AS won,
           COUNT(CASE WHEN LOWER(stage)='lost' THEN 1 END)::int AS lost,
           COALESCE(SUM(CASE WHEN LOWER(stage)='won' THEN expected_value ELSE 0 END),0) AS won_value,
           COALESCE(SUM(CASE WHEN LOWER(stage)='lost' THEN expected_value ELSE 0 END),0) AS lost_value,
           COALESCE(SUM(expected_value * probability_percentage / 100.0) FILTER (WHERE LOWER(stage) NOT IN ('won','lost')),0) AS pipeline_weighted
         FROM opportunities
         WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id=$1)
           AND (LOWER(stage) NOT IN ('won','lost')
                OR (COALESCE(closed_date, updated_at) >= $2::date
                    AND COALESCE(closed_date, updated_at) < ($3::date + INTERVAL '1 day')))
         GROUP BY 1 ORDER BY won_value DESC`,
        [company, fyFrom, fyTo]
      ).catch(softFail('sales.cc')),

      pool.query(
        // sales_orders carries neither product_line nor margin_amount — both live
        // on the opportunity behind the quotation. Reading them off sales_orders
        // raised 'column "product_line" does not exist' on every request, which
        // the .catch below turned into an empty result: the Products tab has been
        // reporting zero revenue, zero margin and zero orders for every line.
        `SELECT
           COALESCE(NULLIF(TRIM(o.product_line),''), 'Unclassified') AS product_line,
           COUNT(*)::int AS orders,
           COALESCE(SUM(COALESCE(so.subtotal, so.total_amount)),0) AS revenue,
           SUM(o.margin_amount) AS margin,
           COUNT(o.margin_amount)::int AS margin_traceable_orders,
           CASE WHEN COALESCE(SUM(COALESCE(so.subtotal, so.total_amount)),0) > 0 AND COUNT(o.margin_amount) > 0
             THEN ROUND(SUM(o.margin_amount)/SUM(COALESCE(so.subtotal, so.total_amount))*100,1)
             END AS margin_pct
         FROM sales_orders so
         LEFT JOIN quotations    q ON q.id = so.quotation_id
         LEFT JOIN opportunities o ON o.id = q.opportunity_id
         WHERE so.deleted_at IS NULL AND ${sqlSalesOrderCounted('so.order_status')}
           AND ($1::int IS NULL OR so.company_id=$1)
           AND so.order_date >= $2::date
           AND so.order_date <  ($3::date + INTERVAL '1 day')
         GROUP BY 1 ORDER BY revenue DESC`,
        [company, fyFrom, fyTo]
      ).catch(softFail('sales.cc')),

      pool.query(
        // Same story: quotations has no product_line of its own.
        `SELECT
           COALESCE(NULLIF(TRIM(o.product_line),''), 'Unclassified') AS product_line,
           COUNT(*)::int AS quotations,
           COALESCE(SUM(q.total_amount),0) AS quoted_value
         FROM quotations q
         LEFT JOIN opportunities o ON o.id = q.opportunity_id
         WHERE q.deleted_at IS NULL AND ($1::int IS NULL OR q.company_id=$1)
           AND q.quotation_date >= $2::date
           AND q.quotation_date <  ($3::date + INTERVAL '1 day')
         GROUP BY 1`,
        [company, fyFrom, fyTo]
      ).catch(softFail('sales.cc')),
    ]);

    // Merge by product line
    const lineMap = {};
    const ensure = (line) => {
      if (!lineMap[line]) lineMap[line] = { product_line: line, won: 0, lost: 0, won_value: 0, lost_value: 0, pipeline_weighted: 0, orders: 0, revenue: 0, margin: null, margin_pct: null, margin_traceable_orders: 0, quotations: 0, quoted_value: 0, win_rate: 0 };
      return lineMap[line];
    };
    oppByLine.rows.forEach(r => {
      const l = ensure(r.product_line);
      l.won = r.won; l.lost = r.lost;
      l.won_value = fmtNum(r.won_value); l.lost_value = fmtNum(r.lost_value);
      l.pipeline_weighted = fmtNum(r.pipeline_weighted);
      l.win_rate = pct(r.won, r.won + r.lost);
    });
    ordersByLine.rows.forEach(r => {
      const l = ensure(r.product_line);
      l.orders = r.orders; l.revenue = fmtNum(r.revenue);
      l.margin = orNull(r.margin); l.margin_pct = orNull(r.margin_pct);
      l.margin_traceable_orders = parseInt(r.margin_traceable_orders || 0);
    });
    quotasByLine.rows.forEach(r => {
      const l = ensure(r.product_line);
      l.quotations = r.quotations; l.quoted_value = fmtNum(r.quoted_value);
    });

    const result = Object.values(lineMap)
      .sort((a, b) => b.revenue - a.revenue)
      .map(l => ({ ...l, fy_year: fyStart }));
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Customer Analytics ────────────────────────────────────────────────────────
router.get('/customer-analytics', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const company = cid(req);
    const limit = Math.min(parseInt(req.query.limit || 20), 100);
    const { fyStart, fyFrom, fyTo } = fyWindow(req);

    const [topCustomers, categories, repeat] = await Promise.all([
      // Orders are aggregated on their own, THEN the opportunity counts are
      // attached. Joining opportunities into the same GROUP BY fanned each order
      // out once per matching opportunity, multiplying total_orders,
      // total_revenue and total_margin by that customer's opportunity count.
      // `so.customer_name` was also a grouping key, so one party split into two
      // rows the moment any of its orders left that denormalised name blank —
      // live data returned "TechCorp Ltd" twice under the same id.
      pool.query(
        `WITH ord AS (
           SELECT so.customer_id,
                  COUNT(*)::int AS total_orders,
                  COALESCE(SUM(COALESCE(so.subtotal, so.total_amount)),0) AS total_revenue,
                  SUM((SELECT o2.margin_amount
                         FROM quotations q2
                         JOIN opportunities o2 ON o2.id = q2.opportunity_id
                        WHERE q2.id = so.quotation_id)) AS total_margin,
                  COUNT((SELECT o2.margin_amount
                           FROM quotations q2
                           JOIN opportunities o2 ON o2.id = q2.opportunity_id
                          WHERE q2.id = so.quotation_id))::int AS margin_traceable_orders,
                  MAX(so.order_date)    AS last_order_date,
                  MAX(so.customer_name) AS fallback_name
           FROM sales_orders so
           WHERE so.deleted_at IS NULL
             AND ${sqlSalesOrderCounted('so.order_status')}
             AND ($1::int IS NULL OR so.company_id=$1)
             AND so.customer_id IS NOT NULL
             AND so.order_date >= $2::date
             AND so.order_date <  ($3::date + INTERVAL '1 day')
           GROUP BY so.customer_id
         ),
         opp AS (
           SELECT acc.party_id AS customer_id,
                  COUNT(*)::int AS opportunities,
                  COUNT(*) FILTER (WHERE LOWER(o.stage)='won')::int  AS won_opportunities,
                  COUNT(*) FILTER (WHERE LOWER(o.stage)='lost')::int AS lost_opportunities
           FROM opportunities o
           JOIN accounts acc ON acc.id = o.account_id AND acc.deleted_at IS NULL
           WHERE o.deleted_at IS NULL
             AND ($1::int IS NULL OR o.company_id=$1)
             AND COALESCE(o.closed_date, o.created_at) >= $2::date
             AND COALESCE(o.closed_date, o.created_at) <  ($3::date + INTERVAL '1 day')
           GROUP BY acc.party_id
         )
         SELECT ord.customer_id AS id,
                COALESCE(p.name, ord.fallback_name) AS customer_name,
                p.city,
                COALESCE(p.party_type, 'Customer') AS category,
                ord.total_orders,
                ord.total_revenue,
                ord.total_margin,
                ord.margin_traceable_orders,
                CASE WHEN ord.total_revenue > 0 AND ord.margin_traceable_orders > 0
                  THEN ROUND(ord.total_margin / ord.total_revenue * 100, 1)
                  END AS margin_pct,
                COALESCE(opp.opportunities, 0)      AS opportunities,
                COALESCE(opp.won_opportunities, 0)  AS won_opportunities,
                COALESCE(opp.lost_opportunities, 0) AS lost_opportunities,
                ord.last_order_date
         FROM ord
         LEFT JOIN parties p ON p.id = ord.customer_id
         LEFT JOIN opp       ON opp.customer_id = ord.customer_id
         ORDER BY ord.total_revenue DESC
         LIMIT $4`,
        [company, fyFrom, fyTo, limit]
      ).catch(softFail('sales.cc')),

      // Customer categories
      pool.query(
        `SELECT
           COALESCE(NULLIF(TRIM(customer_category),''), 'Unclassified') AS category,
           COUNT(*)::int AS opportunities,
           COUNT(CASE WHEN LOWER(stage)='won' THEN 1 END)::int AS won,
           COALESCE(SUM(CASE WHEN LOWER(stage)='won' THEN expected_value ELSE 0 END),0) AS won_value
         FROM opportunities
         WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id=$1)
           AND customer_category IS NOT NULL AND TRIM(customer_category) != ''
           AND COALESCE(closed_date, created_at) >= $2::date
           AND COALESCE(closed_date, created_at) <  ($3::date + INTERVAL '1 day')
         GROUP BY 1 ORDER BY won_value DESC`,
        [company, fyFrom, fyTo]
      ).catch(softFail('sales.cc')),

      // Repeat business ratio
      pool.query(
        `SELECT
           COUNT(DISTINCT customer_id)::int AS total_customers,
           COUNT(DISTINCT CASE WHEN order_count > 1 THEN customer_id END)::int AS repeat_customers
         FROM (
           SELECT customer_id, COUNT(*)::int AS order_count
           FROM sales_orders
           WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id=$1)
             -- Same exclusion the Top Customers list uses. Without it a
             -- cancelled order made a one-order customer look like a repeat one,
             -- and the repeat rate disagreed with the table beside it.
             AND ${sqlSalesOrderCounted('order_status')}
             AND customer_id IS NOT NULL
             AND order_date >= $2::date
             AND order_date <  ($3::date + INTERVAL '1 day')
           GROUP BY customer_id
         ) sub`,
        [company, fyFrom, fyTo]
      ).catch(e => { softFail('scc.repeat')(e); return { rows: [{ total_customers: 0, repeat_customers: 0 }] }; }),
    ]);

    const r = repeat.rows[0] || {};
    res.json({
      fy_year: fyStart,
      top_customers: topCustomers.rows.map(c => ({
        ...c,
        total_revenue: fmtNum(c.total_revenue),
        total_margin:  orNull(c.total_margin),
        margin_pct:    orNull(c.margin_pct),
        // Same rule as the margin above: a customer with no CLOSED opportunity
        // has no win rate. `pct()` returns 0 on an empty denominator, which
        // printed "0.0%" beside a customer who has never lost a deal.
        win_rate:      (c.won_opportunities + c.lost_opportunities) > 0
          ? pct(c.won_opportunities, c.won_opportunities + c.lost_opportunities)
          : null,
      })),
      categories: categories.rows.map(c => ({ ...c, won_value: fmtNum(c.won_value) })),
      repeat_business: {
        total_customers:   parseInt(r.total_customers || 0),
        repeat_customers:  parseInt(r.repeat_customers || 0),
        repeat_pct:        pct(parseInt(r.repeat_customers || 0), parseInt(r.total_customers || 0)),
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Salesperson Scorecard ─────────────────────────────────────────────────────
router.get('/salesperson-scorecard', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const company = cid(req);
    const { fy_year } = req.query;
    const now = new Date();
    const fyStart = parseInt(fy_year) || (now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1);
    const fyFrom  = `${fyStart}-04-01`;
    const fyTo    = `${fyStart + 1}-03-31`;

    const { rows } = await pool.query(
      `WITH reps AS (
         SELECT DISTINCT owner_id AS emp_id
         FROM sales_targets
         WHERE period_type='annual' AND period_year=$3
           AND ($1::int IS NULL OR company_id=$1)
           AND target_type='individual'
       ),
       targets AS (
         SELECT owner_id,
                SUM(target_amount) AS target_rev,
                SUM(target_orders) AS target_ord,
                SUM(commission_rate) / NULLIF(COUNT(*),0) AS avg_comm_rate
         FROM sales_targets
         WHERE period_type='annual' AND period_year=$3
           AND target_type='individual'
           AND ($1::int IS NULL OR company_id=$1)
         GROUP BY owner_id
       ),
       achieved_orders AS (
         SELECT (SELECT u.employee_id FROM users u WHERE u.id = created_by) AS emp_id,
                COUNT(*)::int AS orders_won,
                COALESCE(SUM(COALESCE(subtotal, total_amount)),0) AS achieved_rev,
                SUM((SELECT o2.margin_amount FROM quotations q2 JOIN opportunities o2 ON o2.id = q2.opportunity_id WHERE q2.id = sales_orders.quotation_id)) AS achieved_margin,
                MIN(created_at::date - order_date) AS min_cycle   -- date − date = days (int)
         FROM sales_orders
         WHERE deleted_at IS NULL AND ${sqlSalesOrderCounted('order_status')}
           AND order_date BETWEEN $4 AND $5
           AND ($1::int IS NULL OR company_id=$1)
         GROUP BY 1
       ),
       opp_data AS (
         SELECT assigned_to AS emp_id,
                COUNT(*)::int AS total_opps,
                COUNT(CASE WHEN LOWER(stage)='won' THEN 1 END)::int AS won_opps,
                COUNT(CASE WHEN LOWER(stage)='lost' THEN 1 END)::int AS lost_opps,
                COALESCE(SUM(expected_value * probability_percentage/100.0)
                  FILTER (WHERE LOWER(stage) NOT IN ('won','lost')),0) AS pipeline_weighted,
                ROUND(AVG(sales_cycle_days) FILTER (WHERE sales_cycle_days IS NOT NULL),1) AS avg_cycle_days
         FROM opportunities
         WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id=$1)
         GROUP BY 1
       ),
       quote_data AS (
         SELECT (SELECT u.employee_id FROM users u WHERE u.id = created_by) AS emp_id,
                COUNT(*)::int AS quotes_sent
         FROM quotations
         WHERE deleted_at IS NULL
           AND created_at BETWEEN $4 AND $5
           AND ($1::int IS NULL OR company_id=$1)
         GROUP BY 1
       )
       SELECT
         e.id,
         COALESCE(e.name, e.first_name || ' ' || e.last_name, 'Unknown') AS name,
         e.designation,
         e.company_email AS email,          -- employees has company_email, not email
         COALESCE(t.target_rev, 0)             AS target_revenue,
         COALESCE(t.target_ord, 0)             AS target_orders,
         COALESCE(t.avg_comm_rate, 0)           AS commission_rate,
         COALESCE(ao.achieved_rev, 0)          AS achieved_revenue,
         COALESCE(ao.orders_won, 0)            AS orders_won,
         ao.achieved_margin                    AS achieved_margin,
         COALESCE(od.pipeline_weighted, 0)     AS pipeline_value,
         COALESCE(od.won_opps, 0)              AS won_opportunities,
         COALESCE(od.lost_opps, 0)             AS lost_opportunities,
         COALESCE(od.total_opps, 0)            AS total_opportunities,
         COALESCE(qd.quotes_sent, 0)           AS quotes_sent,
         COALESCE(od.avg_cycle_days, 0)        AS avg_sales_cycle_days,
         CASE WHEN COALESCE(t.target_rev, 0) > 0
           THEN ROUND(COALESCE(ao.achieved_rev,0)/t.target_rev*100,1) ELSE 0 END AS achievement_pct,
         CASE WHEN COALESCE(t.target_rev, 0) > 0
           THEN COALESCE(t.target_rev, 0) - COALESCE(ao.achieved_rev, 0) ELSE 0 END AS gap_value,
         CASE WHEN COALESCE(od.won_opps,0) + COALESCE(od.lost_opps,0) > 0
           THEN ROUND(COALESCE(od.won_opps,0)::numeric/(od.won_opps+od.lost_opps)*100,1)
           ELSE 0 END AS win_rate,
         CASE WHEN COALESCE(qd.quotes_sent,0) > 0
           THEN ROUND(COALESCE(ao.orders_won,0)::numeric/qd.quotes_sent*100,1)
           ELSE 0 END AS quote_conversion_rate,
         CASE WHEN COALESCE(ao.orders_won, 0) > 0
           THEN ROUND(COALESCE(ao.achieved_rev,0)/ao.orders_won,0) ELSE 0 END AS avg_deal_size,
         CASE WHEN COALESCE(ao.achieved_rev,0) > 0
           THEN ROUND(COALESCE(ao.achieved_rev,0)*COALESCE(t.avg_comm_rate,0)/100,0)
           ELSE 0 END AS commission_earned
       FROM employees e
       JOIN (
         SELECT DISTINCT owner_id AS emp_id FROM sales_targets
         WHERE period_type='annual' AND period_year=$3
           AND ($1::int IS NULL OR company_id=$1)
       ) base ON base.emp_id = e.id
       LEFT JOIN targets   t  ON t.owner_id = e.id
       LEFT JOIN achieved_orders ao ON ao.emp_id = e.id
       LEFT JOIN opp_data  od ON od.emp_id = e.id
       LEFT JOIN quote_data qd ON qd.emp_id = e.id
       WHERE e.company_id=$2 OR $2 IS NULL
       ORDER BY achieved_revenue DESC`,
      [company, company, fyStart, fyFrom, fyTo]
    ).catch(softFail('sales.cc'));

    // Commission = the yearly incentive on target achieved (owner, 9 Dec 26) —
    // the slab amount from salesIncentive.service.js, not achieved × a
    // per-target "commission %". Shown to sales managers / admins only: it can
    // be a % of salary.
    const perm = await permissionFor(req, 'sales').catch(() => null);
    const seesPay = perm?.can_approve === true || rolesOf(req).some(r => ['admin', 'super_admin', 'superadmin'].includes(String(r).toLowerCase()));
    let payBy = new Map();
    if (seesPay) {
      const rep = await incentiveReport({ companyId: company, fy: fyStart }).catch(softFail('sales.cc.commission'));
      payBy = new Map((rep?.rows || []).map(x => [String(x.employee_id), x.amount]));
    }

    res.json(rows.map(r => ({
      ...r,
      commission_rate:      undefined,
      target_revenue:       fmtNum(r.target_revenue),
      achieved_revenue:     fmtNum(r.achieved_revenue),
      achieved_margin:      orNull(r.achieved_margin),
      pipeline_value:       fmtNum(r.pipeline_value),
      achievement_pct:      fmtNum(r.achievement_pct),
      gap_value:            fmtNum(r.gap_value),
      win_rate:             fmtNum(r.win_rate),
      quote_conversion_rate:fmtNum(r.quote_conversion_rate),
      avg_deal_size:        fmtNum(r.avg_deal_size),
      commission_earned:    seesPay ? fmtNum(payBy.get(String(r.id)) ?? 0) : null,
      avg_sales_cycle_days: fmtNum(r.avg_sales_cycle_days),
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── CEO Traceability — Lead to Revenue full chain ─────────────────────────────
router.get('/traceability', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const company = cid(req);
    const { customer_id, salesperson_id, limit: lim = 50 } = req.query;
    const limit = Math.min(parseInt(lim), 200);

    const { rows } = await pool.query(
      `SELECT
         l.id                                     AS lead_id,
         l.company_name                            AS lead_name,
         l.lead_source                             AS lead_source,
         l.created_at                             AS lead_created,
         COALESCE(e_lead.name, l.assigned_to::text) AS lead_owner,
         opp.id                                   AS opportunity_id,
         opp.opportunity_name                     AS opportunity_name,
         opp.stage                                AS opportunity_stage,
         opp.expected_value                       AS opportunity_value,
         COALESCE(e_opp.name, opp.assigned_to::text) AS opp_owner,
         opp.product_line,
         opp.competitor,
         opp.lost_reason,
         q.id                                     AS quotation_id,
         q.quotation_number,
         q.total_amount                           AS quotation_value,
         q.status                                 AS quotation_status,
         e_qt.name AS quotation_owner,
         so.id                                    AS sales_order_id,
         so.order_number,
         so.total_amount                          AS order_value,
         (SELECT o2.margin_amount FROM quotations q2 JOIN opportunities o2 ON o2.id = q2.opportunity_id WHERE q2.id = so.quotation_id) AS order_margin,
         so.order_status,
         e_so.name AS order_owner,
         p.id                                     AS project_id,
         p.project_code,
         p.project_name,
         p.status                                 AS project_status
       FROM leads l
       LEFT JOIN employees e_lead ON e_lead.id = l.assigned_to
       LEFT JOIN opportunities opp ON opp.lead_id = l.id AND opp.deleted_at IS NULL
       LEFT JOIN employees e_opp   ON e_opp.id = opp.assigned_to
       LEFT JOIN quotations q ON q.opportunity_id = opp.id AND q.deleted_at IS NULL
       LEFT JOIN employees e_qt   ON e_qt.id = (SELECT u.employee_id FROM users u WHERE u.id = q.created_by)
       LEFT JOIN sales_orders so ON so.quotation_id = q.id AND so.deleted_at IS NULL
       LEFT JOIN employees e_so   ON e_so.id = (SELECT u.employee_id FROM users u WHERE u.id = so.created_by)
       LEFT JOIN quotations   q_p ON q_p.id = so.quotation_id
       LEFT JOIN opportunities o_p ON o_p.id = q_p.opportunity_id
       LEFT JOIN projects p ON p.opportunity_id = o_p.id AND p.deleted_at IS NULL
       WHERE ($1::int IS NULL OR l.company_id=$1)
         AND ($2::int IS NULL OR opp.account_id=$2)
         AND ($3::int IS NULL OR l.assigned_to=$3 OR opp.assigned_to=$3 OR (SELECT u.employee_id FROM users u WHERE u.id = so.created_by)=$3)
       ORDER BY l.created_at DESC
       LIMIT $4`,
      [company, customer_id || null, salesperson_id || null, limit]
    ).catch(softFail('sales.cc'));

    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Lost Deal Analysis ────────────────────────────────────────────────────────
router.get('/lost-deal-analysis', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const company = cid(req);
    // A lost deal is dated by closed_date, falling back to updated_at — the same
    // expression the Top Lost Deals query already reports as `lost_at`.
    const { fyStart, fyFrom, fyTo } = fyWindow(req);

    const [byReason, byCompetitor, bySalesperson, topLost] = await Promise.all([
      pool.query(
        `SELECT COALESCE(NULLIF(TRIM(lost_reason),''),
                         NULLIF(TRIM(close_reason),''),'Not Specified') AS reason,
                COUNT(*)::int AS count,
                COALESCE(SUM(expected_value),0) AS lost_value
         FROM opportunities
         WHERE LOWER(stage)='lost' AND deleted_at IS NULL
           AND ($1::int IS NULL OR company_id=$1)
           AND COALESCE(closed_date, updated_at) >= $2::date
           AND COALESCE(closed_date, updated_at) <  ($3::date + INTERVAL '1 day')
         GROUP BY 1 ORDER BY count DESC LIMIT 15`,
        [company, fyFrom, fyTo]
      ).catch(softFail('sales.cc')),

      // Competitors live in two places on `opportunities`: the scalar
      // `competitor` (set at close time) and the `competitors[]` array (the
      // shortlist captured while bidding). Reading only the scalar meant a deal
      // whose competition was recorded during the bid vanished from this panel.
      // Both are unioned, then matched back to the `competitors` master so the
      // known win rate rides along where the name is on file.
      pool.query(
        `WITH lost AS (
           SELECT id, expected_value, competitor, competitors, company_id
           FROM opportunities
           WHERE LOWER(stage)='lost' AND deleted_at IS NULL
             AND ($1::int IS NULL OR company_id=$1)
             AND COALESCE(closed_date, updated_at) >= $2::date
             AND COALESCE(closed_date, updated_at) <  ($3::date + INTERVAL '1 day')
         ),
         tagged AS (
           SELECT id, expected_value, TRIM(competitor) AS competitor
           FROM lost
           WHERE competitor IS NOT NULL AND TRIM(competitor) <> ''
           UNION
           SELECT l.id, l.expected_value, TRIM(c) AS competitor
           FROM lost l, UNNEST(COALESCE(l.competitors, ARRAY[]::text[])) AS c
           WHERE TRIM(c) <> ''
         )
         SELECT t.competitor,
                COUNT(DISTINCT t.id)::int AS deals_lost,
                COALESCE(SUM(t.expected_value),0) AS value_lost,
                MAX(m.win_rate) AS competitor_win_rate
         FROM tagged t
         LEFT JOIN competitors m
           ON LOWER(m.name) = LOWER(t.competitor)
          AND ($1::int IS NULL OR m.company_id=$1)
         GROUP BY t.competitor
         ORDER BY deals_lost DESC, value_lost DESC LIMIT 10`,
        [company, fyFrom, fyTo]
      ).catch(softFail('sales.cc')),

      pool.query(
        `SELECT COALESCE(e.name, o.assigned_to::text) AS salesperson,
                COUNT(*)::int AS lost,
                COALESCE(SUM(o.expected_value),0) AS lost_value
         FROM opportunities o
         LEFT JOIN employees e ON e.id = o.assigned_to
         WHERE LOWER(o.stage)='lost' AND o.deleted_at IS NULL
           AND ($1::int IS NULL OR o.company_id=$1)
           AND COALESCE(o.closed_date, o.updated_at) >= $2::date
           AND COALESCE(o.closed_date, o.updated_at) <  ($3::date + INTERVAL '1 day')
         GROUP BY 1 ORDER BY lost DESC LIMIT 10`,
        [company, fyFrom, fyTo]
      ).catch(softFail('sales.cc')),

      pool.query(
        // `name` here was unqualified: `opportunities` has no such column, so
        // Postgres resolved it to `employees.name` and the deal-name column of
        // the Top Lost Deals table rendered the salesperson (blank whenever the
        // opportunity was unassigned).
        `SELECT o.opportunity_name AS name,
                o.expected_value,
                COALESCE(NULLIF(TRIM(o.lost_reason),''),
                         NULLIF(TRIM(o.close_reason),'')) AS lost_reason,
                o.competitor, o.product_line,
                COALESCE(e.name, o.assigned_to::text) AS salesperson,
                COALESCE(o.closed_date, o.updated_at) AS lost_at
         FROM opportunities o
         LEFT JOIN employees e ON e.id = o.assigned_to
         WHERE LOWER(o.stage)='lost' AND o.deleted_at IS NULL
           AND ($1::int IS NULL OR o.company_id=$1)
           AND COALESCE(o.closed_date, o.updated_at) >= $2::date
           AND COALESCE(o.closed_date, o.updated_at) <  ($3::date + INTERVAL '1 day')
         ORDER BY expected_value DESC LIMIT 20`,
        [company, fyFrom, fyTo]
      ).catch(softFail('sales.cc')),
    ]);

    const totalLost = byReason.rows.reduce((s, r) => s + r.count, 0);
    const totalLostValue = byReason.rows.reduce((s, r) => s + fmtNum(r.lost_value), 0);

    res.json({
      fy_year:          fyStart,
      total_lost:       totalLost,
      total_lost_value: totalLostValue,
      by_reason:        byReason.rows.map(r => ({ ...r, lost_value: fmtNum(r.lost_value) })),
      by_competitor:    byCompetitor.rows.map(r => ({
        ...r,
        value_lost:          fmtNum(r.value_lost),
        competitor_win_rate: r.competitor_win_rate == null ? null : fmtNum(r.competitor_win_rate),
      })),
      by_salesperson:   bySalesperson.rows.map(r => ({ ...r, lost_value: fmtNum(r.lost_value) })),
      top_lost_deals:   topLost.rows.map(r => ({ ...r, expected_value: fmtNum(r.expected_value) })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Upcoming Closures ─────────────────────────────────────────────────────────
router.get('/upcoming-closures', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const company = cid(req);
    const { days = 30 } = req.query;

    const { rows } = await pool.query(
      `SELECT
         o.id, o.opportunity_name AS name, o.expected_value, o.probability_percentage,
         o.expected_closing_date, o.stage, o.product_line,
         COALESCE(e.name, o.assigned_to::text) AS salesperson,
         COALESCE(p.name, a.name, l.company_name) AS customer,
         -- date − date is already an integer count of days; EXTRACT(DAY FROM int)
         -- does not exist, and the swallowed error kept this list empty (7 Dec 26).
         (o.expected_closing_date - CURRENT_DATE)::int AS days_to_close,
         o.expected_value * o.probability_percentage / 100.0            AS weighted_value
       FROM opportunities o
       LEFT JOIN employees e ON e.id = o.assigned_to
       LEFT JOIN accounts  a ON a.id = o.account_id AND a.deleted_at IS NULL
       LEFT JOIN parties   p ON p.id = a.party_id
       LEFT JOIN leads     l ON l.id = o.lead_id
       WHERE o.deleted_at IS NULL
         AND LOWER(o.stage) NOT IN ('won','lost')
         AND o.expected_closing_date BETWEEN CURRENT_DATE AND CURRENT_DATE + ($2 || ' days')::interval
         AND ($1::int IS NULL OR o.company_id=$1)
       ORDER BY o.expected_closing_date ASC, o.expected_value DESC
       LIMIT 50`,
      [company, parseInt(days)]
    );

    res.json(rows.map(r => ({
      ...r,
      expected_value:    fmtNum(r.expected_value),
      weighted_value:    fmtNum(r.weighted_value),
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Sales Alerts ──────────────────────────────────────────────────────────────
router.get('/alerts', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const company = cid(req);
    const now  = new Date();
    const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const fyFrom  = `${fyStart}-04-01`;
    const fyTo    = `${fyStart + 1}-03-31`;
    const alerts = [];

    const [lowAchievers, stalled, expiringQuotes, pipelineDrop, targets] = await Promise.all([
      // Reps below 50% achievement
      pool.query(
        `SELECT
           COALESCE(e.name, 'Rep') AS name,
           ROUND(COALESCE(SUM(COALESCE(so.subtotal, so.total_amount)),0)/NULLIF(SUM(st.target_amount),0)*100,1) AS achievement_pct,
           SUM(st.target_amount) AS target,
           COALESCE(SUM(COALESCE(so.subtotal, so.total_amount)),0) AS achieved
         FROM sales_targets st
         LEFT JOIN employees e ON e.id = st.owner_id
         LEFT JOIN sales_orders so
                ON (SELECT u.employee_id FROM users u WHERE u.id = so.created_by) = st.owner_id
           AND so.deleted_at IS NULL AND ${sqlSalesOrderCounted('so.order_status')}
           AND so.order_date BETWEEN $2 AND $3
         WHERE st.period_type='annual' AND st.period_year=$4
           AND ($1::int IS NULL OR st.company_id=$1) AND st.target_type='individual'
         GROUP BY e.name, st.owner_id
         HAVING ROUND(COALESCE(SUM(COALESCE(so.subtotal, so.total_amount)),0)/NULLIF(SUM(st.target_amount),0)*100,1) < 50`,
        [company, fyFrom, fyTo, fyStart]
      ).catch(softFail('sales.cc')),

      // Opportunities stalled > 7 days
      pool.query(
        `SELECT o.id, o.opportunity_name AS name, COALESCE(e.name, o.assigned_to::text) AS salesperson,
                o.expected_value, o.stage,
                EXTRACT(DAY FROM (NOW() - o.updated_at))::int AS days_stalled
         FROM opportunities o
         LEFT JOIN employees e ON e.id = o.assigned_to
         WHERE o.deleted_at IS NULL AND LOWER(o.stage) NOT IN ('won','lost')
           AND o.updated_at < NOW() - INTERVAL '7 days'
           AND ($1::int IS NULL OR o.company_id=$1)
         ORDER BY days_stalled DESC LIMIT 10`,
        [company]
      ).catch(softFail('sales.cc')),

      // Quotations expiring in 7 days
      pool.query(
        `SELECT id, quotation_number, customer_name, total_amount,
                (validity_date - CURRENT_DATE)::int AS days_left   -- the column is validity_date
         FROM quotations
         WHERE deleted_at IS NULL AND status IN ('sent','draft')
           AND validity_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 7
           AND ($1::int IS NULL OR company_id=$1)
         ORDER BY validity_date ASC LIMIT 10`,
        [company]
      ).catch(softFail('sales.cc')),

      // Pipeline value drop (simplified: just return open pipeline)
      pool.query(
        `SELECT COALESCE(SUM(expected_value),0) AS pipeline, COUNT(*)::int AS deal_count
         FROM opportunities WHERE deleted_at IS NULL AND LOWER(stage) NOT IN ('won','lost')
           AND ($1::int IS NULL OR company_id=$1)`,
        [company]
      ).catch(e => { softFail('scc.alerts.pipeline')(e); return { rows: [{ pipeline: 0, deal_count: 0 }] }; }),

      pool.query(
        `SELECT COUNT(*) AS cnt FROM sales_targets
         WHERE period_type='annual' AND period_year=$2 AND ($1::int IS NULL OR company_id=$1)`,
        [company, fyStart]
      ).catch(e => { softFail('scc.alerts.count')(e); return { rows: [{ cnt: 0 }] }; }),
    ]);

    lowAchievers.rows.forEach(r => {
      alerts.push({
        type: 'low_achievement', severity: 'critical',
        title: `${r.name} at ${r.achievement_pct}% achievement`,
        message: `Target: ₹${(r.target/100000).toFixed(1)}L · Achieved: ₹${(r.achieved/100000).toFixed(1)}L`,
        entity_type: 'salesperson', entity_name: r.name,
      });
    });
    stalled.rows.forEach(r => {
      alerts.push({
        type: 'stalled_opportunity', severity: 'warning',
        title: `"${r.name}" stalled ${r.days_stalled} days`,
        message: `${r.salesperson} · Stage: ${r.stage} · Value: ₹${(r.expected_value/100000).toFixed(1)}L`,
        entity_type: 'opportunity', entity_id: r.id, entity_name: r.name,
      });
    });
    expiringQuotes.rows.forEach(r => {
      alerts.push({
        type: 'expiring_quotation', severity: r.days_left <= 2 ? 'critical' : 'warning',
        title: `${r.quotation_number} expires in ${r.days_left} day(s)`,
        message: `Customer: ${r.customer_name} · Value: ₹${(r.total_amount/100000).toFixed(1)}L`,
        entity_type: 'quotation', entity_id: r.id, entity_name: r.quotation_number,
      });
    });
    if (parseInt(targets.rows[0]?.cnt || 0) === 0) {
      alerts.push({
        type: 'no_targets', severity: 'info',
        title: `No annual targets set for FY ${fyStart}-${String(fyStart+1).slice(2)}`,
        message: 'Go to Sales → Sales Targets to assign individual and team targets.',
        entity_type: 'system',
      });
    }

    res.json(alerts);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Team / Region / BU Targets ────────────────────────────────────────────────
router.get('/team-targets', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const company = cid(req);
    const { fyStart } = fyWindow(req);
    // The Targets page's own figures (9 Dec 26). This used to credit a BU or
    // region target only with orders whose opportunity named that BU/region
    // (most orders have no opportunity, so ₹0), and its join repeated the
    // target once per matched order. A team / region / BU / company target has
    // no single owner and counts every order in its period, as Sales Targets does.
    // Every period of the FY (10 Dec 26): a manager's team target can be monthly
    // or quarterly; the FY's monthly / quarterly rows carry the FY start year.
    const PERIOD_ORDER = { annual: 0, quarterly: 1, monthly: 2 };
    const fyMonthIdx = (v) => (Number(v) + 8) % 12;   // Apr → 0 … Mar → 11
    const rows = (await salesTargetsRepository.findAll({ period_year: fyStart }, company))
      .filter(r => r.owner_id == null)
      .sort((a, b) => String(a.owner_name).localeCompare(String(b.owner_name))
        || (PERIOD_ORDER[a.period_type] ?? 9) - (PERIOD_ORDER[b.period_type] ?? 9)
        || (a.period_type === 'monthly' ? fyMonthIdx(a.period_value) - fyMonthIdx(b.period_value) : a.period_value - b.period_value));
    res.json(rows.map(r => {
      const target = fmtNum(r.target_amount);
      const achieved = fmtNum(r.achieved_amount);
      return {
        id: r.id,
        target_type: r.target_type,
        group_name: r.owner_name,
        manager_id: r.manager_id ?? null,
        manager_name: r.manager_name ?? null,
        team_size: r.team_size ?? 0,
        period_type: r.period_type,
        period_year: r.period_year,
        period_value: r.period_value,
        target_revenue: target,
        target_orders: Number(r.target_orders || 0),
        achieved_orders: Number(r.achieved_orders || 0),
        achieved_revenue: achieved,
        achievement_pct: pct(achieved, target),
        gap_value: Math.max(0, target - achieved),
      };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Save team/region/BU target ────────────────────────────────────────────────
router.post('/team-targets', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const company = cid(req);
    const {
      target_type, team_name, region, business_unit, manager_id,
      target_amount, target_orders, period_year, period_type, period_value,
    } = req.body;
    if (!target_type || !(Number(target_amount) > 0)) {
      return res.status(400).json({ error: 'Choose a target type and a target above ₹0.' });
    }
    if (!['team', 'regional', 'bu'].includes(target_type)) return res.status(400).json({ error: 'Target type must be team, regional or bu.' });
    // 10 Dec 26: a team target belongs to a manager (their team = everyone
    // reporting to them, at any depth) and can be for a month, a quarter or the
    // year. A region target belongs to its regional manager the same way — the
    // area managers under them and their salespeople all count.
    const byManager = target_type === 'team' || target_type === 'regional';
    const mgr = byManager && manager_id ? parseInt(manager_id, 10) : null;
    if (target_type === 'team' && !mgr && !team_name) return res.status(400).json({ error: 'Choose the team manager.' });
    if (target_type === 'regional' && !mgr) return res.status(400).json({ error: 'Choose the regional manager.' });
    if (mgr) {
      const ok = await pool.query(`SELECT 1 FROM employees WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL`, [mgr, company]);
      if (!ok.rows.length) return res.status(400).json({ error: 'That manager is not in this company.' });
    }
    const fyYear = parseInt(period_year) || (new Date().getMonth() >= 3 ? new Date().getFullYear() : new Date().getFullYear() - 1);
    const pType = ['monthly', 'quarterly', 'annual'].includes(period_type) ? period_type : 'annual';
    const pValue = pType === 'annual' ? fyYear : parseInt(period_value, 10);
    if (pType === 'monthly' && !(pValue >= 1 && pValue <= 12)) return res.status(400).json({ error: 'Choose the month.' });
    if (pType === 'quarterly' && !(pValue >= 1 && pValue <= 4)) return res.status(400).json({ error: 'Choose the quarter.' });
    if (mgr) {
      const dup = await pool.query(`SELECT id FROM sales_targets WHERE company_id = $1 AND manager_id = $2 AND period_type = $3 AND period_year = $4 AND period_value = $5`,
        [company, mgr, pType, fyYear, pValue]);
      if (dup.rows.length) {
        const { rows } = await pool.query(`UPDATE sales_targets SET target_amount = $2, target_orders = $3, team_name = COALESCE($4, team_name),
                                                  region = COALESCE($5, region), target_type = $6, updated_at = NOW() WHERE id = $1 RETURNING *`,
          [dup.rows[0].id, parseFloat(target_amount), parseInt(target_orders || 0), team_name || null, region || null, target_type]);
        return res.json(rows[0]);
      }
    }
    const { rows } = await pool.query(
      `INSERT INTO sales_targets
         (company_id, target_type, team_name, region, business_unit, manager_id,
          period_type, period_year, period_value, target_amount, target_orders, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING *`,
      [company, target_type, team_name||null, region||null, business_unit||null, mgr,
       pType, fyYear, pValue, parseFloat(target_amount), parseInt(target_orders||0), req.user?.employee_id||null]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;
