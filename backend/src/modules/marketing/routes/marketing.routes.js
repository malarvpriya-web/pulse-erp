import express from 'express';
import { sqlSalesOrderBooked } from '../../../shared/statusSets.js';
import pool from '../../shared/db.js';
import { companyOf, employeeOf } from '../../../shared/scope.js';
import { resolveRange, dimension } from '../../../shared/dashboardFilters.js';
import { requirePermission, allowRoles, can } from '../../../middlewares/auth.middleware.js';
import { logAudit } from '../../../services/AuditService.js';
import { validate as validateRules } from '../../../services/ValidationEngineService.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { resolveCampaignId } from '../campaignLink.js';
import leadsRepository from '../../crm/repositories/leads.repository.js';
import { softFail } from '../../../shared/softFail.js';

const router = express.Router();
const cid = req => companyOf(req);

// Every actor column in this module FKs employees, not users:
//   marketing_tasks.created_by, marketing_tasks.assigned_to,
//   timesheet_entries.employee_id, marketing_deliverables.assigned_to,
//   marketing_pursuit_list.assigned_to
// The previous helper was `req.user?.id ?? null`, and the JWT carries `userId`,
// never `id` — so it evaluated to null on EVERY request and every row this
// module wrote had a NULL actor. (Confirmed live 2026-09-03: the only non-null
// created_by values in marketing_tasks were the ones the seeder wrote.)
// employeeOf() resolves the caller's employees.id, falling back to the
// users.employee_id link for tokens minted before the claim existed.
const actorEmployeeId = req => employeeOf(req, pool);

// ── Campaign hours = the company Timesheet (8 Dec 26) ─────────────────────────
// Marketing hours are booked in My Timesheet against a campaign (and optionally
// one of its tasks): timesheet_entries.campaign_id / marketing_task_id. They go
// through the same submit / approve week as project hours. "Logged" counts
// draft, submitted and approved hours; rejected and deleted entries never count.
const HOURS_COUNT = (a) => `${a}.deleted_at IS NULL AND ${a}.status <> 'rejected'`;

// ── Campaign funnel (3 Dec 26) ────────────────────────────────────────────────
// What a campaign actually produced, read from the revenue chain it now feeds
// (campaignLink.js): enquiries → opportunities → quotations → booked orders.
// `actual_leads` is kept in step from leads by trigger leads_campaign_count.
// Revenue is booked sales-order value, the same "won" rule Orders Won/Lost uses;
// ROI = (revenue − spent) / spent. Nothing here is typed or estimated — the old
// ROI was `leads × 5000`, a made-up value per lead.
const FUNNEL_JOIN = (alias = 'mc') => `
  LEFT JOIN LATERAL (
    SELECT
      (SELECT COUNT(*) FROM opportunities o
        WHERE o.campaign_id = ${alias}.id AND o.deleted_at IS NULL)                          AS opportunities,
      (SELECT COUNT(*) FROM opportunities o
        WHERE o.campaign_id = ${alias}.id AND o.deleted_at IS NULL AND LOWER(o.stage) = 'won') AS won_opportunities,
      (SELECT COALESCE(SUM(o.expected_value), 0) FROM opportunities o
        WHERE o.campaign_id = ${alias}.id AND o.deleted_at IS NULL
          AND LOWER(o.stage) NOT IN ('won','lost','shelved'))                                 AS open_pipeline,
      (SELECT COUNT(*) FROM quotations q
        WHERE q.campaign_id = ${alias}.id AND q.deleted_at IS NULL)                          AS quotations,
      (SELECT COUNT(*) FROM sales_orders so
        WHERE so.campaign_id = ${alias}.id AND so.deleted_at IS NULL
          AND ${sqlSalesOrderBooked('so.order_status')})                                     AS orders_booked,
      (SELECT COALESCE(SUM(so.total_amount), 0) FROM sales_orders so
        WHERE so.campaign_id = ${alias}.id AND so.deleted_at IS NULL
          AND ${sqlSalesOrderBooked('so.order_status')})                                     AS revenue
  ) fn ON TRUE`;
const ROI_SQL = (spent, revenue) =>
  `CASE WHEN COALESCE(${spent},0) > 0 THEN ROUND((COALESCE(${revenue},0) - ${spent})::numeric / ${spent} * 100, 1) END`;

// ── Campaign spend (8 Dec 26) ─────────────────────────────────────────────────
// ONE rule: spend = approved supplier bills tagged to the campaign (ex-GST, in
// INR) + "other spend" typed on the campaign (mc.spent) for costs that never
// pass through a bill. A bill counts once it is in the ledger — draft, pending
// and rejected bills are not spend yet; cancelled / void never are.
const SPEND_JOIN = (alias = 'mc') => `
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(b.subtotal * COALESCE(NULLIF(b.exchange_rate, 0), 1)), 0) AS billed_spent,
           COUNT(*) AS bill_count
      FROM bills b
     WHERE b.campaign_id = ${alias}.id AND b.deleted_at IS NULL
       AND b.status NOT IN ('draft','pending','rejected','cancelled','void')
  ) sp ON TRUE`;
const TOTAL_SPENT = (alias = 'mc') => `(COALESCE(${alias}.spent, 0) + COALESCE(sp.billed_spent, 0))`;

// ── Vocabularies (8 Dec 26) ───────────────────────────────────────────────────
// The pages offered one list while the rows held another (Standard / Routine…),
// so filters matched nothing. New values must come from these lists; a row
// that already holds an older value keeps it until someone changes it.
export const CAMPAIGN_TYPES = ['email', 'social', 'event', 'content', 'paid', 'referral', 'trade_show', 'webinar'];
export const CAMPAIGN_STATUSES = ['draft', 'active', 'paused', 'completed', 'cancelled'];
export const DELIVERABLE_TYPES = ['email', 'social_post', 'blog', 'ad', 'video', 'brochure', 'case_study', 'presentation'];
export const PRIORITIES = ['low', 'medium', 'high', 'critical'];
const PRIORITY_ORDER = (col) => `CASE LOWER(${col}) WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END`;
function vocabRefusal(field, value, list, current) {
  if (value === undefined || value === null || value === '') return null;
  if (list.includes(value) || (current !== undefined && value === current)) return null;
  return `${field} must be one of ${list.join(', ')}`;
}
const normPriority = v => (v === undefined || v === null || v === '' ? v : String(v).trim().toLowerCase());
const todayIST = () => new Date().toLocaleDateString('en-CA');

// ── Dashboard ─────────────────────────────────────────────────────────────────
router.get('/dashboard', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const company_id = cid(req);
    // Dashboard filter bar: ?period / ?from / ?to / ?type / ?status.
    // The period applies to start_date — a campaign belongs to the window it ran
    // in, which is also what the monthly-leads series is keyed on.
    const range = resolveRange(req.query, { defaultPeriod: 'last12m' });
    const type = dimension(req.query, 'type');
    const status = dimension(req.query, 'status');
    // $1 company, $2 from, $3 to, $4 type, $5 status — referenced by every query
    // below via `scope`, so no parameter is left untyped.
    const p = [company_id, range.from, range.to, type, status];
    // company_id is NULL-tolerant here, matching the app-wide
    // `($n::int IS NULL OR company_id = $n)` convention. The previous bare
    // `company_id = $1` returned nothing at all for a global-scope super_admin.
    const scope = `($1::int IS NULL OR company_id = $1)
      AND ($2::date IS NULL OR start_date >= $2::date)
      AND ($3::date IS NULL OR start_date <= $3::date)
      AND ($4::text IS NULL OR type = $4)
      AND ($5::text IS NULL OR status = $5)`;

    const [statsR, topR, monthlyR] = await Promise.all([
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status='active')      AS active_campaigns,
          COUNT(*)                                      AS total_campaigns,
          COALESCE(SUM(budget), 0)                     AS total_budget,
          COALESCE(SUM(${TOTAL_SPENT()}), 0)           AS total_spent,
          COALESCE(SUM(sp.billed_spent), 0)            AS billed_spent,
          COALESCE(SUM(actual_leads), 0)               AS total_leads_generated,
          COALESCE(SUM(fn.opportunities), 0)           AS total_opportunities,
          COALESCE(SUM(fn.orders_booked), 0)           AS total_orders,
          COALESCE(SUM(fn.revenue), 0)                 AS total_revenue,
          ${ROI_SQL(`SUM(${TOTAL_SPENT()})`, 'SUM(fn.revenue)')}  AS avg_roi
        FROM marketing_campaigns mc ${FUNNEL_JOIN('mc')} ${SPEND_JOIN('mc')}
        WHERE ${scope}`, p),

      // (recent_campaigns removed 8 Dec 26 — it repeated the Campaigns list.)

      // Top performing = most booked revenue, then most enquiries.
      pool.query(`
        SELECT id, name, type, status, actual_leads, budget, ${TOTAL_SPENT()} AS spent, fn.revenue, fn.orders_booked,
               ${ROI_SQL(TOTAL_SPENT(), 'fn.revenue')} AS roi
        FROM marketing_campaigns mc ${FUNNEL_JOIN('mc')} ${SPEND_JOIN('mc')}
        WHERE ${scope}
        ORDER BY fn.revenue DESC, actual_leads DESC LIMIT 5`, p),

      // Enquiries tagged to a campaign, by the month the ENQUIRY came in (7 Dec
      // 26). It used to sum each campaign's running total under its start
      // month, so a campaign started in March put all later enquiries in March.
      // Type / status narrow by the campaign; the period applies to the enquiry.
      pool.query(`
        SELECT TO_CHAR(DATE_TRUNC('month', l.created_at), 'Mon YY') AS month,
               COUNT(*)::int                                        AS leads
          FROM leads l
          JOIN marketing_campaigns mc ON mc.id = l.campaign_id
         WHERE ($1::int IS NULL OR l.company_id = $1)
           AND ($2::date IS NULL OR l.created_at >= $2::date)
           AND ($3::date IS NULL OR l.created_at <  $3::date + 1)
           AND ($4::text IS NULL OR mc.type = $4)
           AND ($5::text IS NULL OR mc.status = $5)
           AND l.deleted_at IS NULL
         GROUP BY DATE_TRUNC('month', l.created_at)
         ORDER BY DATE_TRUNC('month', l.created_at)`, p),
    ]);

    res.json({
      period:           range.period,
      period_label:     range.label,
      stats:            statsR.rows[0],
      top_performing:   topR.rows,
      monthly_leads:    monthlyR.rows,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Dashboard filter options ──────────────────────────────────────────────────
// Distinct values across ALL campaigns in scope, so selecting one doesn't
// collapse the dropdown.
router.get('/dashboard/filter-options', requirePermission('marketing', 'view'), async (req, res) => {
  const distinct = (col) => pool
    .query(`SELECT DISTINCT ${col} AS v FROM marketing_campaigns
             WHERE ($1::int IS NULL OR company_id = $1)
               AND ${col} IS NOT NULL AND TRIM(${col}) <> ''
             ORDER BY v`, [cid(req)])
    .catch(softFail('marketing'));
  // Every status is offered (the list used to be built from the data, so with
  // all campaigns active only "active" could be picked). Types = the standard
  // list plus any older value still on a row.
  const types = await distinct('type');
  res.json({
    types: [...new Set([...CAMPAIGN_TYPES, ...types.rows.map(r => r.v)])],
    statuses: CAMPAIGN_STATUSES,
  });
});

// ── Campaign picker for other modules (8 Dec 26) ─────────────────────────────
// Finance tags a supplier bill with the campaign it paid for. Finance users may
// hold no Marketing grant, so this minimal list (id, code, name, status) is
// open to either module's viewers.
router.get('/campaigns/options', async (req, res) => {
  try {
    if (!(await can(req, 'marketing', 'view')) && !(await can(req, 'finance', 'view'))) {
      return res.status(403).json({ error: 'Not allowed' });
    }
    const { rows } = await pool.query(
      `SELECT id, campaign_code, name, status FROM marketing_campaigns
        WHERE ($1::int IS NULL OR company_id = $1)
        ORDER BY (status IN ('active','paused','draft')) DESC, created_at DESC`, [cid(req)]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Campaign Stats ────────────────────────────────────────────────────────────
// Status counts for the Campaigns list (8 Dec 26). Money and enquiry totals
// live on the Dashboard only (GET /dashboard) — the list used to repeat them.
router.get('/campaigns/stats', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        COUNT(*)::int                                     AS total,
        COUNT(*) FILTER (WHERE status='active')::int      AS active,
        COUNT(*) FILTER (WHERE status='paused')::int      AS paused,
        COUNT(*) FILTER (WHERE status='draft')::int       AS draft,
        COUNT(*) FILTER (WHERE status='completed')::int   AS completed,
        COUNT(*) FILTER (WHERE end_date < CURRENT_DATE AND status IN ('draft','active','paused'))::int AS past_end
      FROM marketing_campaigns WHERE company_id = $1`, [cid(req)]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Campaigns CRUD ────────────────────────────────────────────────────────────
router.get('/campaigns', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const { status, type, search } = req.query;
    const params = [cid(req)];
    let idx = 2;
    let where = `WHERE mc.company_id = $1`;
    if (status) { where += ` AND mc.status = $${idx++}`; params.push(status); }
    if (type)   { where += ` AND mc.type   = $${idx++}`; params.push(type); }
    if (search) { where += ` AND mc.name ILIKE $${idx++}`; params.push(`%${search}%`); }

    if (req.query.owner_id) { where += ` AND mc.owner_id = $${idx++}`; params.push(req.query.owner_id); }
    const { rows } = await pool.query(`
      SELECT mc.*,
        e.name                    AS owner_name,
        (SELECT COUNT(*) FROM marketing_tasks mt WHERE mt.campaign_id = mc.id)        AS task_count,
        (SELECT COUNT(*) FROM marketing_deliverables md WHERE md.campaign_id = mc.id) AS deliverable_count,
        fn.opportunities, fn.won_opportunities, fn.open_pipeline, fn.quotations,
        fn.orders_booked, fn.revenue,
        mc.spent                  AS other_spent,
        (mc.end_date < CURRENT_DATE AND mc.status IN ('draft','active','paused')) AS is_past_end,
        sp.billed_spent, sp.bill_count,
        ${TOTAL_SPENT()}          AS total_spent,
        ${ROI_SQL(TOTAL_SPENT(), 'fn.revenue')} AS roi,
        CASE WHEN COALESCE(mc.actual_leads,0) > 0 THEN ROUND(${TOTAL_SPENT()}::numeric / mc.actual_leads, 2) END AS cost_per_lead,
        -- Budget alert: Marketing Settings → budget alert threshold (% of budget spent).
        (COALESCE(mc.budget,0) > 0 AND ${TOTAL_SPENT()} >= mc.budget * COALESCE(ms.budget_alert_threshold, 80) / 100) AS budget_alert
      FROM marketing_campaigns mc
      LEFT JOIN employees e ON e.id = mc.owner_id
      LEFT JOIN marketing_settings ms ON ms.company_id = mc.company_id
      ${FUNNEL_JOIN('mc')}
      ${SPEND_JOIN('mc')}
      ${where}
      ORDER BY mc.created_at DESC`, params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/campaigns/:id/analytics', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const id = req.params.id;
    const co = cid(req);
    // Scoped: this read had no company filter, so any campaign id was readable.
    const { rows: [c] } = await pool.query(
      `SELECT mc.id, mc.campaign_code, mc.name, mc.type, mc.status, mc.start_date, mc.end_date, mc.description,
              mc.target_audience, mc.budget, mc.spent AS other_spent, sp.billed_spent, ${TOTAL_SPENT()} AS spent,
              mc.actual_leads, mc.target_leads, e.name AS owner_name, fn.*
         FROM marketing_campaigns mc
         LEFT JOIN employees e ON e.id = mc.owner_id
         ${FUNNEL_JOIN('mc')} ${SPEND_JOIN('mc')}
        WHERE mc.id = $1 AND mc.company_id = $2`, [id, co]);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    // Everything about one campaign on one screen (8 Dec 26): before, its
    // target accounts, tasks, deliverables and hours each sat on their own
    // page behind a campaign filter.
    const [leadR, oppR, quoteR, orderR, targetR, taskR, delivR, hoursR, billR] = await Promise.all([
      pool.query(`SELECT id, iem_no AS number, company_name AS name, status, estimated_value AS value, created_at
                    FROM leads WHERE campaign_id = $1 AND company_id = $2 AND deleted_at IS NULL
                   ORDER BY created_at DESC LIMIT 50`, [id, co]),
      pool.query(`SELECT id, opportunity_number AS number, opportunity_name AS name, stage AS status,
                         expected_value AS value, created_at
                    FROM opportunities WHERE campaign_id = $1 AND company_id = $2 AND deleted_at IS NULL
                   ORDER BY created_at DESC LIMIT 50`, [id, co]),
      pool.query(`SELECT q.id, q.quotation_number AS number, COALESCE(p.name, q.customer_name) AS name,
                         q.status, q.total_amount AS value, q.created_at
                    FROM quotations q LEFT JOIN parties p ON p.id = q.customer_id
                   WHERE q.campaign_id = $1 AND q.company_id = $2 AND q.deleted_at IS NULL
                   ORDER BY q.created_at DESC LIMIT 50`, [id, co]),
      pool.query(`SELECT so.id, so.order_number AS number, COALESCE(p.name, so.customer_name) AS name,
                         so.order_status AS status, so.total_amount AS value, so.created_at
                    FROM sales_orders so LEFT JOIN parties p ON p.id = so.customer_id
                   WHERE so.campaign_id = $1 AND so.company_id = $2 AND so.deleted_at IS NULL
                   ORDER BY so.created_at DESC LIMIT 50`, [id, co]),
      pool.query(`SELECT mpl.id, COALESCE(a.name, mpl.account_name) AS name, mpl.status, mpl.priority,
                         e.name AS assigned_to_name, l.iem_no AS lead_number, mpl.lead_id
                    FROM marketing_pursuit_list mpl
                    LEFT JOIN accounts a ON a.id = mpl.account_id
                    LEFT JOIN employees e ON e.id = mpl.assigned_to
                    LEFT JOIN leads l ON l.id = mpl.lead_id
                   WHERE mpl.campaign_id = $1 AND mpl.company_id = $2
                   ORDER BY ${PRIORITY_ORDER('mpl.priority')} DESC, mpl.created_at DESC`, [id, co]),
      pool.query(`SELECT mt.id, mt.title AS name, mt.status, mt.priority, mt.due_date, e.name AS assigned_to_name,
                         ${OVERDUE_SQL('mt', 'completed')} AS is_overdue,
                         (SELECT COALESCE(SUM(h.hours_worked), 0) FROM timesheet_entries h WHERE h.marketing_task_id = mt.id AND ${HOURS_COUNT('h')}) AS hours_logged
                    FROM marketing_tasks mt LEFT JOIN employees e ON e.id = mt.assigned_to
                   WHERE mt.campaign_id = $1 AND mt.company_id = $2
                   ORDER BY mt.due_date NULLS LAST`, [id, co]),
      pool.query(`SELECT md.id, md.name, md.type, md.status, md.due_date, md.delivered_at, e.name AS assigned_to_name,
                         ${OVERDUE_SQL('md', 'delivered')} AS is_overdue
                    FROM marketing_deliverables md LEFT JOIN employees e ON e.id = md.assigned_to
                   WHERE md.campaign_id = $1 AND md.company_id = $2
                   ORDER BY md.due_date NULLS LAST`, [id, co]),
      pool.query(`SELECT e.id, e.name, e.status AS employee_status, SUM(h.hours_worked)::float AS hours,
                         COALESCE(SUM(h.hours_worked) FILTER (WHERE h.status = 'approved'), 0)::float AS approved_hours,
                         COUNT(*)::int AS entries
                    FROM timesheet_entries h JOIN employees e ON e.id = h.employee_id
                   WHERE h.campaign_id = $1 AND h.company_id = $2 AND ${HOURS_COUNT('h')}
                   GROUP BY e.id, e.name, e.status ORDER BY hours DESC`, [id, co]),
      pool.query(`SELECT b.id, b.bill_number AS number, COALESCE(p.name, b.party_name) AS name, b.bill_date,
                         b.status, (b.subtotal * COALESCE(NULLIF(b.exchange_rate, 0), 1)) AS value,
                         b.status NOT IN ('draft','pending','rejected','cancelled','void') AS counted
                    FROM bills b LEFT JOIN parties p ON p.id = b.supplier_id
                   WHERE b.campaign_id = $1 AND b.company_id = $2 AND b.deleted_at IS NULL
                   ORDER BY b.bill_date DESC`, [id, co]),
    ]);
    const spent = parseFloat(c.spent || 0);
    const leads = parseInt(c.actual_leads || 0, 10);
    const revenue = parseFloat(c.revenue || 0);
    const tasks = taskR.rows;
    const delivCounts = {};
    for (const d of delivR.rows) delivCounts[d.status] = (delivCounts[d.status] || 0) + 1;
    res.json({
      campaign: {
        id: c.id, campaign_code: c.campaign_code, name: c.name, type: c.type, status: c.status,
        start_date: c.start_date, end_date: c.end_date, description: c.description,
        target_audience: c.target_audience, owner_name: c.owner_name,
      },
      task_completion:   { total: tasks.length, completed: tasks.filter(t => t.status === 'completed').length },
      deliverable_status: Object.entries(delivCounts).map(([status, cnt]) => ({ status, cnt })),
      budget: c.budget, spent: c.spent, other_spent: c.other_spent, billed_spent: c.billed_spent,
      actual_leads: c.actual_leads, target_leads: c.target_leads,
      funnel: {
        leads, opportunities: Number(c.opportunities), won_opportunities: Number(c.won_opportunities),
        quotations: Number(c.quotations), orders_booked: Number(c.orders_booked), revenue,
        open_pipeline: Number(c.open_pipeline),
      },
      records: { enquiries: leadR.rows, opportunities: oppR.rows, quotations: quoteR.rows, orders: orderR.rows },
      work: { target_accounts: targetR.rows, tasks, deliverables: delivR.rows, hours: hoursR.rows, bills: billR.rows },
      cost_per_lead: leads > 0 ? Number((spent / leads).toFixed(2)) : null,
      roi: spent > 0 ? Number(((revenue - spent) / spent * 100).toFixed(1)) : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /campaigns/:id removed 8 Dec 26: unused — the list carries every field
// and Results reads /campaigns/:id/analytics.

router.post('/campaigns', requirePermission('marketing', 'add'), async (req, res) => {
  try {
    // Marketing Settings supplies the defaults and the campaign number.
    const { rows: [ms] } = await pool.query(
      `SELECT default_campaign_type, default_owner_id FROM marketing_settings WHERE company_id = $1`, [cid(req)]);
    const { name, status = 'draft', budget = 0, spent = 0, target_leads = 0,
            start_date, end_date, description, target_audience } = req.body;
    const type = req.body.type || ms?.default_campaign_type || 'email';
    const owner_id = req.body.owner_id || ms?.default_owner_id || null;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const badVocab = vocabRefusal('type', type, CAMPAIGN_TYPES) || vocabRefusal('status', status, CAMPAIGN_STATUSES);
    if (badVocab) return res.status(400).json({ error: badVocab });
    const badOwner = await employeeRefusal(req, owner_id);
    if (badOwner) return res.status(400).json({ error: 'Owner not found' });
    const pastEnd = endedRefusal(status, end_date);
    if (pastEnd) return res.status(400).json({ error: pastEnd });
    if (start_date && end_date && String(end_date) < String(start_date)) {
      return res.status(400).json({ error: 'end_date cannot be before start_date' });
    }
    if (Number(budget) < 0) return res.status(400).json({ error: 'budget cannot be negative' });
    if (Number(spent) < 0) return res.status(400).json({ error: 'spent cannot be negative' });
    // Configurable rules (module 'marketing'), empty until migration 20260904000002.
    const ruleCheck = await validateRules('marketing', req.body, { partial: false, companyId: cid(req) });
    if (!ruleCheck.valid) {
      return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', errors: ruleCheck.errors });
    }
    // Next campaign number, taken atomically from the settings row.
    await pool.query(`INSERT INTO marketing_settings (company_id) VALUES ($1) ON CONFLICT (company_id) DO NOTHING`, [cid(req)]);
    const { rows: [num] } = await pool.query(
      `UPDATE marketing_settings SET campaign_next = COALESCE(campaign_next, 1001) + 1
        WHERE company_id = $1
        RETURNING COALESCE(campaign_prefix, 'CAMP') || '-' || (campaign_next - 1) AS code`, [cid(req)]);
    const { rows } = await pool.query(`
      INSERT INTO marketing_campaigns
        (company_id, name, type, status, budget, target_leads, start_date, end_date, owner_id, description, created_by,
         campaign_code, spent, target_audience)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
      [cid(req), String(name).trim(), type, status, budget, target_leads,
       start_date || null, end_date || null, owner_id || null, description || null,
       await actorEmployeeId(req), num?.code || null, Number(spent) || 0, target_audience || null]);
    logAudit({ userId: req.user?.userId, module: 'marketing', recordId: rows[0].id,
               recordType: 'campaign', action: 'create', newData: rows[0], req });
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/campaigns/:id', requirePermission('marketing', 'edit'), async (req, res) => {
  try {
    const partialCheck = await validateRules('marketing', req.body, { partial: true, companyId: cid(req) });
    if (!partialCheck.valid) {
      return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', errors: partialCheck.errors });
    }
    // actual_leads is NOT editable: it is counted from enquiries (trigger
    // leads_campaign_count). The number is assigned once and never edited.
    const allowed = ['name','type','status','budget','spent','target_leads',
                     'start_date','end_date','owner_id','description','target_audience'];
    if (req.body.spent !== undefined && Number(req.body.spent) < 0) return res.status(400).json({ error: 'spent cannot be negative' });
    if (req.body.budget !== undefined && Number(req.body.budget) < 0) return res.status(400).json({ error: 'budget cannot be negative' });
    const sets = []; const vals = [];
    allowed.forEach(f => {
      if (req.body[f] !== undefined) { sets.push(`${f} = $${sets.length + 1}`); vals.push(req.body[f] === "" ? null : req.body[f]); }
    });
    if (!sets.length) return res.json({});
    const { rows: [before] } = await pool.query(
      `SELECT * FROM marketing_campaigns WHERE id = $1 AND company_id = $2`, [req.params.id, cid(req)]);
    if (!before) return res.status(404).json({ error: 'Campaign not found' });
    // Checked against the row as it will be after the edit, not just the body.
    const d = v => (v ? (v instanceof Date ? v.toLocaleDateString('en-CA') : String(v).slice(0, 10)) : null);
    const after = {
      type: req.body.type ?? before.type, status: req.body.status ?? before.status,
      start: req.body.start_date !== undefined ? d(req.body.start_date) : d(before.start_date),
      end:   req.body.end_date   !== undefined ? d(req.body.end_date)   : d(before.end_date),
    };
    if (req.body.name !== undefined && !String(req.body.name || '').trim()) return res.status(400).json({ error: 'name is required' });
    const badVocab = vocabRefusal('type', req.body.type, CAMPAIGN_TYPES, before.type)
                  || vocabRefusal('status', req.body.status, CAMPAIGN_STATUSES);
    if (badVocab) return res.status(400).json({ error: badVocab });
    if (after.start && after.end && after.end < after.start) return res.status(400).json({ error: 'end_date cannot be before start_date' });
    const badOwner = await employeeRefusal(req, req.body.owner_id);
    if (badOwner) return res.status(400).json({ error: 'Owner not found' });
    const pastEnd = endedRefusal(after.status, after.end);
    if (pastEnd) return res.status(400).json({ error: pastEnd });
    sets.push(`updated_at = NOW()`);
    vals.push(req.params.id, cid(req));
    const { rows } = await pool.query(
      `UPDATE marketing_campaigns SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND company_id = $${vals.length} RETURNING *`,
      vals);
    logAudit({ userId: req.user?.userId, module: 'marketing', recordId: req.params.id,
               recordType: 'campaign', action: 'update', oldData: before, newData: rows[0], req });
    res.json(rows[0] || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/campaigns/:id/status', requirePermission('marketing', 'edit'), captureBefore('marketing_campaigns'), async (req, res) => {
  try {
    const bad = vocabRefusal('status', req.body.status, CAMPAIGN_STATUSES) || (!req.body.status && 'status is required');
    if (bad) return res.status(400).json({ error: bad });
    const { rows: [cur] } = await pool.query(
      `SELECT end_date FROM marketing_campaigns WHERE id = $1 AND company_id = $2`, [req.params.id, cid(req)]);
    if (!cur) return res.status(404).json({ error: 'Campaign not found' });
    const pastEnd = endedRefusal(req.body.status, cur.end_date);
    if (pastEnd) return res.status(400).json({ error: pastEnd });
    const { rows } = await pool.query(
      `UPDATE marketing_campaigns SET status = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3 RETURNING *`,
      [req.body.status, req.params.id, cid(req)]);
    res.json(rows[0] || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// A campaign ends on its end date (8 Dec 26): the daily job completes it
// (jobs/campaignLifecycle.cron.js). Re-opening it without moving the end date
// would only be undone the next morning, so it is refused here.
function endedRefusal(status, endDate) {
  if (!endDate || !['draft', 'active', 'paused'].includes(status)) return null;
  const end = endDate instanceof Date ? endDate.toLocaleDateString('en-CA') : String(endDate).slice(0, 10);
  return end < todayIST() ? `This campaign ended on ${end} — move the end date forward to keep it ${status}` : null;
}

router.delete('/campaigns/:id', requirePermission('marketing', 'delete'), async (req, res) => {
  try {
    const { rows: [before] } = await pool.query(
      `SELECT * FROM marketing_campaigns WHERE id = $1 AND company_id = $2`, [req.params.id, cid(req)]);
    if (!before) return res.status(404).json({ error: 'Campaign not found' });
    await pool.query(`DELETE FROM marketing_campaigns WHERE id = $1 AND company_id = $2`, [req.params.id, cid(req)]);
    logAudit({ userId: req.user?.userId, module: 'marketing', recordId: req.params.id,
               recordType: 'campaign', action: 'delete', oldData: before, req });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Analytics Summary ─────────────────────────────────────────────────────────
// /analytics/summary removed 8 Dec 26: no screen called it; it repeated the
// Dashboard totals (GET /dashboard is the one source of campaign totals).

// ── Shared checks ─────────────────────────────────────────────────────────────
// A row's assignee must be an employee of the caller's company (the FK alone
// accepted any tenant's employee id).
async function employeeRefusal(req, id) {
  if (id === undefined || id === null || id === '') return null;
  const { rowCount } = await pool.query(
    `SELECT 1 FROM employees WHERE id = $1 AND company_id = $2`, [id, cid(req)]);
  return rowCount ? null : 'Assignee not found';
}
const TASK_STATUSES = ['pending', 'in_progress', 'completed'];
const DELIVERABLE_STATUSES = ['pending', 'in_progress', 'delivered'];
// "Overdue" is not stored — it is a due date in the past on an open row.
const OVERDUE_SQL = (a, done) => `(${a}.due_date < CURRENT_DATE AND ${a}.status <> '${done}')`;

// ── Tasks ─────────────────────────────────────────────────────────────────────
router.get('/tasks', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const { campaign_id, assigned_to, status } = req.query;
    const params = [cid(req)]; let idx = 2;
    let where = `WHERE mt.company_id = $1`;
    if (campaign_id) { where += ` AND mt.campaign_id = $${idx++}`; params.push(campaign_id); }
    if (assigned_to) { where += ` AND mt.assigned_to = $${idx++}`; params.push(assigned_to); }
    // 'overdue' was offered by the page but matched no stored status (7 Dec 26).
    if (status === 'overdue') where += ` AND ${OVERDUE_SQL('mt', 'completed')}`;
    else if (status) { where += ` AND mt.status = $${idx++}`; params.push(status); }

    const { rows } = await pool.query(`
      SELECT mt.*, e.name AS assigned_to_name, mc.name AS campaign_name,
             ${OVERDUE_SQL('mt', 'completed')} AS is_overdue,
             (SELECT COALESCE(SUM(h.hours_worked), 0) FROM timesheet_entries h WHERE h.marketing_task_id = mt.id AND ${HOURS_COUNT('h')}) AS hours_logged
      FROM marketing_tasks mt
      LEFT JOIN employees e ON e.id = mt.assigned_to
      LEFT JOIN marketing_campaigns mc ON mc.id = mt.campaign_id
      ${where}
      ORDER BY mt.due_date ASC NULLS LAST`, params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/tasks', requirePermission('marketing', 'add'), async (req, res) => {
  try {
    const { campaign_id, title, description, assigned_to, due_date } = req.body;
    const priority = normPriority(req.body.priority) || 'medium';
    if (!String(title || '').trim()) return res.status(400).json({ error: 'Task title is required' });
    const badPri = vocabRefusal('priority', priority, PRIORITIES);
    if (badPri) return res.status(400).json({ error: badPri });
    const badEmp = await employeeRefusal(req, assigned_to);
    if (badEmp) return res.status(400).json({ error: badEmp });
    const { rows } = await pool.query(`
      INSERT INTO marketing_tasks
        (company_id, campaign_id, title, description, assigned_to, due_date, priority, created_by, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending') RETURNING *`,
      [cid(req), await resolveCampaignId(pool, cid(req), { campaign_id }), String(title).trim(), description || null,
       assigned_to || null, due_date || null, priority || 'medium', await actorEmployeeId(req)]);
    res.status(201).json(rows[0]);
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

router.patch('/tasks/:id', requirePermission('marketing', 'edit'), captureBefore('marketing_tasks'), async (req, res) => {
  try {
    const body = { ...req.body };
    if (body.status !== undefined && !TASK_STATUSES.includes(body.status)) {
      return res.status(400).json({ error: `status must be one of ${TASK_STATUSES.join(', ')}` });
    }
    if (body.title !== undefined && !String(body.title || '').trim()) return res.status(400).json({ error: 'Task title is required' });
    if (body.priority !== undefined) body.priority = normPriority(body.priority) || 'medium';
    const badPri = vocabRefusal('priority', body.priority, PRIORITIES);
    if (badPri) return res.status(400).json({ error: badPri });
    const badEmp = await employeeRefusal(req, body.assigned_to);
    if (badEmp) return res.status(400).json({ error: badEmp });
    if (body.campaign_id) body.campaign_id = await resolveCampaignId(pool, cid(req), { campaign_id: body.campaign_id });
    const allowed = ['title','description','assigned_to','due_date','status','priority','campaign_id'];
    const sets = []; const vals = [];
    allowed.forEach(f => {
      if (body[f] !== undefined) { sets.push(`${f} = $${sets.length + 1}`); vals.push(body[f] === "" ? null : body[f]); }
    });
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    vals.push(req.params.id, cid(req));
    const { rows } = await pool.query(
      `UPDATE marketing_tasks SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND company_id = $${vals.length} RETURNING *`,
      vals);
    if (!rows.length) return res.status(404).json({ error: 'Task not found' });
    res.json(rows[0]);
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

router.patch('/tasks/:id/complete', requirePermission('marketing', 'edit'), captureBefore('marketing_tasks'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE marketing_tasks SET status = 'completed' WHERE id = $1 AND company_id = $2 RETURNING *`,
      [req.params.id, cid(req)]);
    if (!rows.length) return res.status(404).json({ error: 'Task not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/tasks/:id', requirePermission('marketing', 'delete'), captureBefore('marketing_tasks'), async (req, res) => {
  try {
    const { rowCount } = await pool.query(`DELETE FROM marketing_tasks WHERE id = $1 AND company_id = $2`, [req.params.id, cid(req)]);
    if (!rowCount) return res.status(404).json({ error: 'Task not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Deliverables ──────────────────────────────────────────────────────────────
router.get('/deliverables', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const { campaign_id, status, assigned_to } = req.query;
    const params = [cid(req)]; let idx = 2;
    let where = `WHERE md.company_id = $1`;
    if (campaign_id) { where += ` AND md.campaign_id = $${idx++}`; params.push(campaign_id); }
    if (assigned_to) { where += ` AND md.assigned_to = $${idx++}`; params.push(assigned_to); }
    if (status === 'overdue') where += ` AND ${OVERDUE_SQL('md', 'delivered')}`;
    else if (status) { where += ` AND md.status = $${idx++}`; params.push(status); }

    const { rows } = await pool.query(`
      SELECT md.*, e.name AS assigned_to_name, mc.name AS campaign_name,
             ${OVERDUE_SQL('md', 'delivered')} AS is_overdue
      FROM marketing_deliverables md
      LEFT JOIN employees e ON e.id = md.assigned_to
      LEFT JOIN marketing_campaigns mc ON mc.id = md.campaign_id
      ${where}
      ORDER BY md.due_date ASC NULLS LAST`, params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/deliverables', requirePermission('marketing', 'add'), async (req, res) => {
  try {
    const { campaign_id, name, type, due_date, assigned_to, notes } = req.body;
    if (!String(name || '').trim()) return res.status(400).json({ error: 'Deliverable name is required' });
    const badType = vocabRefusal('type', type, DELIVERABLE_TYPES);
    if (badType) return res.status(400).json({ error: badType });
    const badEmp = await employeeRefusal(req, assigned_to);
    if (badEmp) return res.status(400).json({ error: badEmp });
    const { rows } = await pool.query(`
      INSERT INTO marketing_deliverables (company_id, campaign_id, name, type, due_date, assigned_to, notes, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'pending') RETURNING *`,
      [cid(req), await resolveCampaignId(pool, cid(req), { campaign_id }), String(name).trim(), type || null,
       due_date || null, assigned_to || null, notes || null]);
    res.status(201).json(rows[0]);
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

router.patch('/deliverables/:id', requirePermission('marketing', 'edit'), captureBefore('marketing_deliverables'), async (req, res) => {
  try {
    const body = { ...req.body };
    if (body.status !== undefined && !DELIVERABLE_STATUSES.includes(body.status)) {
      return res.status(400).json({ error: `status must be one of ${DELIVERABLE_STATUSES.join(', ')}` });
    }
    if (body.name !== undefined && !String(body.name || '').trim()) return res.status(400).json({ error: 'Deliverable name is required' });
    if (body.type !== undefined && body.type !== '' && !DELIVERABLE_TYPES.includes(body.type)) {
      const { rows: [cur] } = await pool.query(`SELECT type FROM marketing_deliverables WHERE id = $1 AND company_id = $2`, [req.params.id, cid(req)]);
      const badType = vocabRefusal('type', body.type, DELIVERABLE_TYPES, cur?.type);
      if (badType) return res.status(400).json({ error: badType });
    }
    const badEmp = await employeeRefusal(req, body.assigned_to);
    if (badEmp) return res.status(400).json({ error: badEmp });
    if (body.campaign_id) body.campaign_id = await resolveCampaignId(pool, cid(req), { campaign_id: body.campaign_id });
    const allowed = ['name','type','status','due_date','assigned_to','notes','campaign_id'];
    const sets = []; const vals = [];
    allowed.forEach(f => {
      if (body[f] !== undefined) { sets.push(`${f} = $${sets.length + 1}`); vals.push(body[f] === "" ? null : body[f]); }
    });
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    // delivered_at follows the status: stamped on delivery, cleared if re-opened.
    const statusIdx = allowed.filter(f => body[f] !== undefined).indexOf('status');
    if (statusIdx >= 0) sets.push(`delivered_at = CASE WHEN $${statusIdx + 1}::varchar = 'delivered' THEN COALESCE(delivered_at, NOW()) ELSE NULL END`);
    vals.push(req.params.id, cid(req));
    const { rows } = await pool.query(
      `UPDATE marketing_deliverables SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND company_id = $${vals.length} RETURNING *`,
      vals);
    if (!rows.length) return res.status(404).json({ error: 'Deliverable not found' });
    res.json(rows[0]);
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

router.delete('/deliverables/:id', requirePermission('marketing', 'delete'), captureBefore('marketing_deliverables'), async (req, res) => {
  try {
    const { rowCount } = await pool.query(`DELETE FROM marketing_deliverables WHERE id = $1 AND company_id = $2`, [req.params.id, cid(req)]);
    if (!rowCount) return res.status(404).json({ error: 'Deliverable not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/deliverables/:id/deliver', requirePermission('marketing', 'edit'), captureBefore('marketing_deliverables'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      UPDATE marketing_deliverables
        SET status = 'delivered', delivered_at = NOW(), notes = COALESCE($1, notes)
      WHERE id = $2 AND company_id = $3 RETURNING *`,
      [req.body.notes || null, req.params.id, cid(req)]);
    if (!rows.length) return res.status(404).json({ error: 'Deliverable not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Orders Won/Lost was removed 7 Dec 26: it repeated CRM → Analysis → Won/Lost
// deals (which has a campaign filter) and called a cancelled ORDER "lost".
// Marketing → Analytics → "Won / Lost" now opens that one report.

// ── Pursuit List ──────────────────────────────────────────────────────────────
router.get('/pursuit-list', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const { status, campaign_id } = req.query;
    const params = [cid(req)]; let idx = 2;
    let where = `WHERE mpl.company_id = $1`;
    if (status)      { where += ` AND mpl.status = $${idx++}`;      params.push(status); }
    if (campaign_id) { where += ` AND mpl.campaign_id = $${idx++}`; params.push(campaign_id); }

    const { rows } = await pool.query(`
      SELECT mpl.*,
        COALESCE(a.name, mpl.account_name) AS display_account_name,
        e.name  AS assigned_to_name,
        mc.name AS campaign_name,
        l.iem_no AS lead_iem_no, l.status AS lead_status,
        act.activity_count, act.last_activity_at, act.last_activity_type
      FROM marketing_pursuit_list mpl
      LEFT JOIN LATERAL (
        SELECT COUNT(*) AS activity_count, MAX(ca.activity_date) AS last_activity_at,
               (ARRAY_AGG(ca.activity_type ORDER BY ca.activity_date DESC))[1] AS last_activity_type
          FROM crm_activities ca
         WHERE ca.deleted_at IS NULL
           AND (ca.target_account_id = mpl.id OR (mpl.lead_id IS NOT NULL AND ca.lead_id = mpl.lead_id))
      ) act ON TRUE
      LEFT JOIN accounts a ON a.id = mpl.account_id
      LEFT JOIN leads l ON l.id = mpl.lead_id
      LEFT JOIN employees e ON e.id = mpl.assigned_to
      LEFT JOIN marketing_campaigns mc ON mc.id = mpl.campaign_id
      ${where}
      ORDER BY ${PRIORITY_ORDER('mpl.priority')} DESC, mpl.created_at DESC`, params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/pursuit-list', requirePermission('marketing', 'add'), async (req, res) => {
  try {
    const { account_id, account_name, campaign_id, assigned_to, notes } = req.body;
    if (!account_id && !String(account_name || '').trim()) {
      return res.status(400).json({ error: 'Pick an account or type the company name' });
    }
    // Default priority: Marketing Settings → default pursuit priority.
    const { rows: [ms] } = await pool.query(
      `SELECT default_pursuit_priority FROM marketing_settings WHERE company_id = $1`, [cid(req)]);
    const priority = normPriority(req.body.priority) || normPriority(ms?.default_pursuit_priority) || 'medium';
    const badPri = vocabRefusal('priority', priority, PRIORITIES);
    if (badPri) return res.status(400).json({ error: badPri });
    const badEmp = await employeeRefusal(req, assigned_to);
    if (badEmp) return res.status(400).json({ error: badEmp });
    if (account_id) {
      const ok = await pool.query(`SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`, [account_id, cid(req)]);
      if (!ok.rowCount) return res.status(400).json({ error: 'Account not found' });
    }
    const { rows } = await pool.query(`
      INSERT INTO marketing_pursuit_list
        (company_id, account_id, account_name, campaign_id, priority, assigned_to, notes, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'targeted') RETURNING *`,
      [cid(req), account_id || null, account_name || null,
       await resolveCampaignId(pool, cid(req), { campaign_id }),
       priority, assigned_to || null, notes || null]);
    res.status(201).json(rows[0]);
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

// POST /pursuit-list/import — add many target accounts from a CSV (8 Dec 26).
// Body: { rows: [{ account, campaign, priority, owner, notes }] } — the page
// parses the file. Each value is matched by name, never trusted as an id:
//   account  → a CRM account of this company (exact name, any case), else kept as typed text
//   campaign → campaign code or name;   owner → employee name or company e-mail
// A row already on the list for the same account + campaign is skipped, so
// importing the same file twice adds nothing. All-or-nothing per file.
router.post('/pursuit-list/import', requirePermission('marketing', 'add'), async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
  if (!rows || !rows.length) return res.status(400).json({ error: 'No rows to import' });
  if (rows.length > 1000) return res.status(400).json({ error: 'At most 1000 rows per file' });
  const co = cid(req);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [ms] } = await client.query(
      `SELECT default_pursuit_priority FROM marketing_settings WHERE company_id = $1`, [co]);
    const [acc, camp, emp, existing] = await Promise.all([
      client.query(`SELECT id, LOWER(TRIM(COALESCE(name, account_name))) AS k FROM accounts WHERE company_id = $1`, [co]),
      client.query(`SELECT id, LOWER(TRIM(name)) AS n, LOWER(TRIM(COALESCE(campaign_code, ''))) AS c FROM marketing_campaigns WHERE company_id = $1`, [co]),
      client.query(`SELECT id, LOWER(TRIM(name)) AS n, LOWER(TRIM(COALESCE(company_email, ''))) AS m FROM employees WHERE company_id = $1`, [co]),
      client.query(`SELECT account_id, LOWER(TRIM(COALESCE(account_name, ''))) AS k, campaign_id FROM marketing_pursuit_list WHERE company_id = $1`, [co]),
    ]);
    const accBy = new Map(acc.rows.map(r => [r.k, r.id]));
    const seen = new Set(existing.rows.map(r => `${r.account_id ?? 'n:' + r.k}|${r.campaign_id ?? ''}`));
    const created = []; const skipped = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {};
      const line = i + 2;   // + header row, 1-based
      const name = String(r.account || '').trim();
      if (!name) { skipped.push({ line, reason: 'No account name' }); continue; }
      const accountId = accBy.get(name.toLowerCase()) ?? null;
      let campaignId = null;
      if (String(r.campaign || '').trim()) {
        const k = String(r.campaign).trim().toLowerCase();
        const hit = camp.rows.find(c => c.c === k || c.n === k);
        if (!hit) { skipped.push({ line, account: name, reason: `Campaign "${r.campaign}" not found` }); continue; }
        campaignId = hit.id;
      }
      let ownerId = null;
      if (String(r.owner || '').trim()) {
        const k = String(r.owner).trim().toLowerCase();
        const hits = emp.rows.filter(e => e.m === k || e.n === k);
        if (hits.length !== 1) { skipped.push({ line, account: name, reason: hits.length ? `Owner "${r.owner}" matches more than one employee — use the e-mail` : `Owner "${r.owner}" not found` }); continue; }
        ownerId = hits[0].id;
      }
      const priority = normPriority(r.priority) || normPriority(ms?.default_pursuit_priority) || 'medium';
      if (!PRIORITIES.includes(priority)) { skipped.push({ line, account: name, reason: `Priority must be one of ${PRIORITIES.join(', ')}` }); continue; }
      const key = `${accountId ?? 'n:' + name.toLowerCase()}|${campaignId ?? ''}`;
      if (seen.has(key)) { skipped.push({ line, account: name, reason: 'Already on the list for this campaign' }); continue; }
      seen.add(key);
      const { rows: [row] } = await client.query(`
        INSERT INTO marketing_pursuit_list
          (company_id, account_id, account_name, campaign_id, priority, assigned_to, notes, status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'targeted') RETURNING id`,
        [co, accountId, accountId ? null : name, campaignId, priority, ownerId, String(r.notes || '').trim() || null]);
      created.push({ line, id: row.id, account: name, matched_account: !!accountId });
    }
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId, module: 'marketing', recordType: 'target_account', action: 'import',
               newData: { created: created.length, skipped: skipped.length }, req });
    res.status(201).json({ created: created.length, skipped, rows: created });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(e.statusCode || 500).json({ error: e.message });
  } finally { client.release(); }
});

// POST /pursuit-list/:id/create-lead — hand a target account to CRM as an
// enquiry carrying the campaign. Before 3 Dec 26 "converted" was only a label.
router.post('/pursuit-list/:id/create-lead', requirePermission('marketing', 'edit'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [t] } = await client.query(
      `SELECT mpl.*, COALESCE(a.name, a.account_name, mpl.account_name) AS company,
              a.email, a.phone, a.industry
         FROM marketing_pursuit_list mpl
         LEFT JOIN accounts a ON a.id = mpl.account_id
        WHERE mpl.id = $1 AND mpl.company_id = $2 FOR UPDATE OF mpl`, [req.params.id, cid(req)]);
    if (!t) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Target account not found' }); }
    if (t.lead_id) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'An enquiry already exists for this account', lead_id: t.lead_id }); }
    if (!t.company) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'This row has no company name' }); }
    const lead = await leadsRepository.create({
      company_name: t.company, email: t.email || null, phone: t.phone || null, industry: t.industry || null,
      lead_source: 'Campaign', status: 'New', notes: t.notes || null,
      assigned_to: t.assigned_to || null, campaign_id: t.campaign_id || null,
      company_id: cid(req), created_by: req.user?.userId ?? null,
    }, client);
    await client.query(
      `UPDATE marketing_pursuit_list SET lead_id = $1, status = 'converted' WHERE id = $2`, [lead.id, t.id]);
    // Calls / meetings logged on the target account become the start of the
    // enquiry's trail — one log, not a Marketing copy and a CRM copy.
    await client.query(
      `UPDATE crm_activities SET lead_id = $1 WHERE target_account_id = $2 AND lead_id IS NULL`, [lead.id, t.id]);
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId, module: 'marketing', recordId: t.id, recordType: 'target_account',
               action: 'update', newData: { lead_id: lead.id, status: 'converted' }, req });
    res.status(201).json({ lead, target_account_id: t.id });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(e.statusCode || 500).json({ error: e.message });
  } finally { client.release(); }
});

router.patch('/pursuit-list/:id', requirePermission('marketing', 'edit'), captureBefore('marketing_pursuit_list'), async (req, res) => {
  try {
    const allowed = ['status','notes','priority','assigned_to','campaign_id','account_name','account_id'];
    const body = { ...req.body };
    // '' from the form clears an optional link; FK/int columns reject ''.
    for (const k of ['assigned_to', 'campaign_id', 'account_id']) if (body[k] === '') body[k] = null;
    if (body.priority === '') delete body.priority;
    if (body.priority !== undefined) body.priority = normPriority(body.priority);
    const badPri = vocabRefusal('priority', body.priority, PRIORITIES);
    if (badPri) return res.status(400).json({ error: badPri });
    if (body.status !== undefined) {
      const { rows: [cur] } = await pool.query(
        `SELECT mpl.status, mpl.lead_id, l.iem_no FROM marketing_pursuit_list mpl
           LEFT JOIN leads l ON l.id = mpl.lead_id
          WHERE mpl.id = $1 AND mpl.company_id = $2`, [req.params.id, cid(req)]);
      if (!cur) return res.status(404).json({ error: 'Target account not found' });
      // One status: once the account is a CRM enquiry, its progress is the
      // enquiry's status (CRM → Enquiries). A second "contacted / dropped"
      // here only drifted from it (7 Dec 26).
      if (cur.lead_id && body.status !== cur.status) {
        return res.status(409).json({ error: `Handed to CRM as enquiry ${cur.iem_no || cur.lead_id} — update its status there`, lead_id: cur.lead_id });
      }
      if (!cur.lead_id && body.status === 'converted') {
        return res.status(400).json({ error: 'Use "Create enquiry" — converted means an enquiry exists in CRM' });
      }
    }
    const badEmp = await employeeRefusal(req, body.assigned_to);
    if (badEmp) return res.status(400).json({ error: badEmp });
    if (body.account_id) {
      const ok = await pool.query(`SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`, [body.account_id, cid(req)]);
      if (!ok.rowCount) return res.status(400).json({ error: 'Account not found' });
    }
    if (body.campaign_id) body.campaign_id = await resolveCampaignId(pool, cid(req), { campaign_id: body.campaign_id });
    const sets = []; const vals = [];
    allowed.forEach(f => {
      if (body[f] !== undefined) { sets.push(`${f} = $${sets.length + 1}`); vals.push(body[f]); }
    });
    if (!sets.length) return res.json({});
    vals.push(req.params.id, cid(req));
    const { rows } = await pool.query(
      `UPDATE marketing_pursuit_list SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND company_id = $${vals.length} RETURNING *`,
      vals);
    if (!rows.length) return res.status(404).json({ error: 'Target account not found' });
    res.json(rows[0]);
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

router.delete('/pursuit-list/:id', requirePermission('marketing', 'delete'), captureBefore('marketing_pursuit_list'), async (req, res) => {
  try {
    const { rowCount } = await pool.query(`DELETE FROM marketing_pursuit_list WHERE id = $1 AND company_id = $2`, [req.params.id, cid(req)]);
    if (!rowCount) return res.status(404).json({ error: 'Target account not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Target account call log (7 Dec 26) ────────────────────────────────────────
// Writes to the ONE activity log, crm_activities — the same rows CRM →
// Activities, the enquiry trail and the Sales Calendar show. Before the hand-off
// a row carries target_account_id (+ account and campaign); after it, lead_id
// too, so the enquiry shows it. There is no Marketing-only log.
const ACTIVITY_TYPES = ['call', 'email', 'meeting', 'visit', 'whatsapp', 'note'];
router.get('/pursuit-list/:id/activities', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const { rows: [t] } = await pool.query(
      `SELECT id, lead_id FROM marketing_pursuit_list WHERE id = $1 AND company_id = $2`, [req.params.id, cid(req)]);
    if (!t) return res.status(404).json({ error: 'Target account not found' });
    const { rows } = await pool.query(`
      SELECT ca.id, ca.activity_type, ca.subject, ca.description, ca.activity_date, ca.duration_mins,
             ca.next_followup_date, ca.lead_id, ca.target_account_id, e.name AS performed_by_name
        FROM crm_activities ca
        LEFT JOIN employees e ON e.id = ca.performed_by
       WHERE ca.company_id = $1 AND ca.deleted_at IS NULL
         AND (ca.target_account_id = $2 OR ($3::int IS NOT NULL AND ca.lead_id = $3))
       ORDER BY ca.activity_date DESC`, [cid(req), t.id, t.lead_id]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/pursuit-list/:id/activities', requirePermission('marketing', 'edit'), async (req, res) => {
  try {
    const { activity_type, description, activity_date, duration_mins, next_followup_date } = req.body;
    if (!ACTIVITY_TYPES.includes(activity_type)) return res.status(400).json({ error: `activity_type must be one of ${ACTIVITY_TYPES.join(', ')}` });
    if (!String(description || '').trim()) return res.status(400).json({ error: 'What happened? Notes are required' });
    const when = activity_date ? new Date(activity_date) : new Date();
    if (Number.isNaN(when.getTime())) return res.status(400).json({ error: 'activity_date is not a valid date' });
    if (when.getTime() > Date.now() + 5 * 60 * 1000) return res.status(400).json({ error: 'Log what already happened — plan future work as a follow-up date' });
    const { rows: [t] } = await pool.query(
      `SELECT mpl.*, l.iem_no FROM marketing_pursuit_list mpl LEFT JOIN leads l ON l.id = mpl.lead_id
        WHERE mpl.id = $1 AND mpl.company_id = $2`, [req.params.id, cid(req)]);
    if (!t) return res.status(404).json({ error: 'Target account not found' });
    const subject = `${activity_type.charAt(0).toUpperCase() + activity_type.slice(1)} — ${t.account_name || 'target account'}`;
    const { rows: [act] } = await pool.query(`
      INSERT INTO crm_activities
        (company_id, activity_type, subject, description, activity_date, duration_mins, next_followup_date,
         account_id, lead_id, campaign_id, target_account_id, performed_by, created_by, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'completed') RETURNING *`,
      [cid(req), activity_type, subject, String(description).trim(), when, Number(duration_mins) || null,
       next_followup_date || null, t.account_id, t.lead_id, t.campaign_id, t.id,
       await actorEmployeeId(req), req.user?.userId ?? null]);
    // First real contact moves a 'targeted' row to 'contacted' — no second
    // click to keep the stage in step with the log.
    if (!t.lead_id && t.status === 'targeted' && activity_type !== 'note') {
      await pool.query(`UPDATE marketing_pursuit_list SET status = 'contacted' WHERE id = $1`, [t.id]);
    }
    res.status(201).json(act);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Campaign hours (read-only; logged in My Timesheet since 8 Dec 26) ──────────
router.get('/timesheets/summary', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const month = parseInt(req.query.month) || new Date().getMonth() + 1;
    const year  = parseInt(req.query.year)  || new Date().getFullYear();
    const { rows } = await pool.query(`
      SELECT e.id, e.name, e.status AS employee_status,
        COALESCE(SUM(te.hours_worked), 0)::float AS total_hours,
        COALESCE(SUM(te.hours_worked) FILTER (WHERE te.status = 'approved'), 0)::float AS approved_hours
      FROM employees e
      JOIN timesheet_entries te
        ON te.employee_id = e.id AND te.company_id = $1 AND te.campaign_id IS NOT NULL
       AND ${HOURS_COUNT('te')}
       AND EXTRACT(MONTH FROM te.work_date) = $2
       AND EXTRACT(YEAR  FROM te.work_date) = $3
      -- Everyone who logged campaign hours in the month, leavers included.
      WHERE e.company_id = $1
      GROUP BY e.id, e.name, e.status
      ORDER BY total_hours DESC`, [cid(req), month, year]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const TS_STATUSES = ['draft', 'submitted', 'approved', 'rejected'];

router.get('/timesheets', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const { employee_id, month, year, status } = req.query;
    const params = [cid(req)]; let idx = 2;
    let where = `WHERE te.company_id = $1 AND te.campaign_id IS NOT NULL AND te.deleted_at IS NULL`;
    if (employee_id) { where += ` AND te.employee_id = $${idx++}`; params.push(employee_id); }
    if (req.query.campaign_id) { where += ` AND te.campaign_id = $${idx++}`; params.push(req.query.campaign_id); }
    if (month)       { where += ` AND EXTRACT(MONTH FROM te.work_date) = $${idx++}`; params.push(month); }
    if (year)        { where += ` AND EXTRACT(YEAR  FROM te.work_date) = $${idx++}`; params.push(year); }
    if (TS_STATUSES.includes(status)) { where += ` AND te.status = $${idx++}`; params.push(status); }
    const me = await actorEmployeeId(req);
    params.push(me ?? null);
    const { rows } = await pool.query(`
      SELECT te.id, te.employee_id, te.campaign_id, te.marketing_task_id AS task_id,
             to_char(te.work_date, 'YYYY-MM-DD') AS date, te.hours_worked::float AS hours,
             te.description, te.status, te.rejection_reason,
             e.name AS employee_name, e.status AS employee_status,
             mc.name AS campaign_name, mt.title AS task_name, ap.name AS approver_name,
             COALESCE(te.employee_id = $${params.length}::int, FALSE) AS mine
      FROM timesheet_entries te
      LEFT JOIN employees e ON e.id = te.employee_id
      LEFT JOIN employees ap ON ap.id = te.approved_by
      LEFT JOIN marketing_campaigns mc ON mc.id = te.campaign_id
      LEFT JOIN marketing_tasks mt ON mt.id = te.marketing_task_id
      ${where}
      ORDER BY te.work_date DESC, e.name`, params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Writes moved to the company Timesheet: My Timesheet for your own week
// (submit → reporting manager / campaign owner approves), POST /timesheets
// for a reviewer recording someone else's.
const movedToMyTimesheet = (req, res) => res.status(410).json({
  error: 'Campaign hours are logged in My Timesheet now — pick the campaign there and submit the week.',
  code: 'MOVED_TO_MY_TIMESHEET',
});
router.post('/timesheets', movedToMyTimesheet);
router.patch('/timesheets/:id', movedToMyTimesheet);
router.delete('/timesheets/:id', movedToMyTimesheet);

// ── Months with marketing work (8 Dec 26) ────────────────────────────────────
// Team Performance and Timesheet Entry open on the current month, which is
// often empty; this lets them point at the latest month that has work.
router.get('/work-months', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT y::int AS year, m::int AS month FROM (
        SELECT EXTRACT(YEAR FROM work_date) y, EXTRACT(MONTH FROM work_date) m FROM timesheet_entries
         WHERE company_id = $1 AND campaign_id IS NOT NULL AND deleted_at IS NULL
        UNION
        SELECT EXTRACT(YEAR FROM COALESCE(due_date, created_at::date)), EXTRACT(MONTH FROM COALESCE(due_date, created_at::date))
          FROM marketing_tasks WHERE company_id = $1
        UNION
        SELECT EXTRACT(YEAR FROM activity_date), EXTRACT(MONTH FROM activity_date)
          FROM crm_activities WHERE company_id = $1 AND target_account_id IS NOT NULL AND deleted_at IS NULL
      ) x WHERE y IS NOT NULL ORDER BY y DESC, m DESC LIMIT 36`, [cid(req)]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── User Performance ──────────────────────────────────────────────────────────
// Every column is the SELECTED MONTH (7 Dec 26). Tasks were counted all-time
// while hours were monthly, so "Completion" mixed two periods.
//   tasks_assigned  — tasks due in the month (created in it when undated)
//   tasks_completed — of those, completed
//   tasks_overdue   — of those, past due and still open
//   hours_logged    — campaign hours in the company Timesheet dated in the month (not rejected)
//   enquiries_handed — target accounts handed to CRM whose enquiry was created in the month
//   activities_logged — calls / meetings / e-mails logged on target accounts in the month
router.get('/user-performance', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const month = parseInt(req.query.month) || new Date().getMonth() + 1;
    const year  = parseInt(req.query.year)  || new Date().getFullYear();
    const { rows } = await pool.query(`
      SELECT e.id, e.name, e.designation, e.status AS employee_status,
        COALESCE(t.tasks_assigned, 0)::int     AS tasks_assigned,
        COALESCE(t.tasks_completed, 0)::int    AS tasks_completed,
        COALESCE(t.tasks_overdue, 0)::int      AS tasks_overdue,
        COALESCE(h.hours_logged, 0)::float     AS hours_logged,
        COALESCE(p.enquiries_handed, 0)::int   AS enquiries_handed,
        COALESCE(a.activities_logged, 0)::int  AS activities_logged
      FROM employees e
      LEFT JOIN (
        SELECT assigned_to,
               COUNT(*)                                                         AS tasks_assigned,
               COUNT(*) FILTER (WHERE status = 'completed')                      AS tasks_completed,
               COUNT(*) FILTER (WHERE due_date < CURRENT_DATE AND status <> 'completed') AS tasks_overdue
          FROM marketing_tasks
         WHERE company_id = $1
           AND EXTRACT(MONTH FROM COALESCE(due_date, created_at::date)) = $2
           AND EXTRACT(YEAR  FROM COALESCE(due_date, created_at::date)) = $3
         GROUP BY assigned_to
      ) t ON t.assigned_to = e.id
      LEFT JOIN (
        SELECT employee_id, SUM(hours_worked) AS hours_logged
          FROM timesheet_entries te
         WHERE company_id = $1 AND campaign_id IS NOT NULL AND ${HOURS_COUNT('te')}
           AND EXTRACT(MONTH FROM work_date) = $2
           AND EXTRACT(YEAR  FROM work_date) = $3
         GROUP BY employee_id
      ) h ON h.employee_id = e.id
      LEFT JOIN (
        SELECT mpl.assigned_to, COUNT(*) AS enquiries_handed
          FROM marketing_pursuit_list mpl
          JOIN leads l ON l.id = mpl.lead_id
         WHERE mpl.company_id = $1
           AND EXTRACT(MONTH FROM l.created_at) = $2
           AND EXTRACT(YEAR  FROM l.created_at) = $3
         GROUP BY mpl.assigned_to
      ) p ON p.assigned_to = e.id
      LEFT JOIN (
        SELECT performed_by, COUNT(*) AS activities_logged
          FROM crm_activities
         WHERE company_id = $1 AND deleted_at IS NULL AND target_account_id IS NOT NULL
           AND EXTRACT(MONTH FROM activity_date) = $2
           AND EXTRACT(YEAR  FROM activity_date) = $3
         GROUP BY performed_by
      ) a ON a.performed_by = e.id
      -- Everyone with work on record, leavers included (flagged by
      -- employee_status): their tasks and hours were done.
      WHERE e.company_id = $1
        AND (COALESCE(t.tasks_assigned, 0) > 0 OR COALESCE(h.hours_logged, 0) > 0
          OR COALESCE(p.enquiries_handed, 0) > 0 OR COALESCE(a.activities_logged, 0) > 0)
      ORDER BY tasks_completed DESC, hours_logged DESC`, [cid(req), month, year]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// /analytics/campaign-roi and /analytics/leads-by-campaign were removed 7 Dec 26:
// no screen called them, and they repeated the campaign funnel (FUNNEL_JOIN)
// with a second revenue rule that also counted deleted orders.

// ── Settings ──────────────────────────────────────────────────────────────────
router.get('/settings', requirePermission('marketing', 'view'), async (req, res) => {
  try {
    const company_id = cid(req);
    await pool.query(
      `INSERT INTO marketing_settings (company_id) VALUES ($1) ON CONFLICT (company_id) DO NOTHING`,
      [company_id]);
    const { rows } = await pool.query(`SELECT * FROM marketing_settings WHERE company_id = $1`, [company_id]);
    res.json(rows[0] || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/settings', allowRoles('admin', 'super_admin'), async (req, res) => {
  try {
    const {
      default_campaign_type, fiscal_year_start, budget_alert_threshold,
      auto_assign_tasks, default_pursuit_priority,
      notify_new_lead, notify_campaign_end, notify_budget_alert,
      default_owner_id, auto_close_days, lead_expiry_days,
      currency, campaign_prefix, campaign_next,
    } = req.body;
    const badSetting = vocabRefusal('default_campaign_type', default_campaign_type, CAMPAIGN_TYPES)
      || vocabRefusal('default_pursuit_priority', normPriority(default_pursuit_priority), PRIORITIES)
      || (budget_alert_threshold != null && !(Number(budget_alert_threshold) >= 1 && Number(budget_alert_threshold) <= 100) && 'budget_alert_threshold must be 1–100')
      || await employeeRefusal(req, default_owner_id);
    if (badSetting) return res.status(400).json({ error: badSetting });
    const { rows } = await pool.query(`
      INSERT INTO marketing_settings
        (company_id, default_campaign_type, fiscal_year_start, budget_alert_threshold,
         auto_assign_tasks, default_pursuit_priority,
         notify_new_lead, notify_campaign_end, notify_budget_alert,
         default_owner_id, auto_close_days, lead_expiry_days,
         currency, campaign_prefix, campaign_next)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT (company_id) DO UPDATE SET
        default_campaign_type    = EXCLUDED.default_campaign_type,
        fiscal_year_start        = EXCLUDED.fiscal_year_start,
        budget_alert_threshold   = EXCLUDED.budget_alert_threshold,
        auto_assign_tasks        = EXCLUDED.auto_assign_tasks,
        default_pursuit_priority = EXCLUDED.default_pursuit_priority,
        notify_new_lead          = EXCLUDED.notify_new_lead,
        notify_campaign_end      = EXCLUDED.notify_campaign_end,
        notify_budget_alert      = EXCLUDED.notify_budget_alert,
        default_owner_id         = EXCLUDED.default_owner_id,
        auto_close_days          = EXCLUDED.auto_close_days,
        lead_expiry_days         = EXCLUDED.lead_expiry_days,
        currency                 = EXCLUDED.currency,
        campaign_prefix          = EXCLUDED.campaign_prefix,
        campaign_next            = EXCLUDED.campaign_next
      RETURNING *`,
      [cid(req),
       default_campaign_type    || 'email',
       fiscal_year_start        || 4,
       budget_alert_threshold   ?? 80,
       auto_assign_tasks        ?? false,
       normPriority(default_pursuit_priority) || 'medium',
       notify_new_lead          ?? false,
       notify_campaign_end      ?? false,
       notify_budget_alert      ?? false,
       default_owner_id         || null,
       auto_close_days          ?? 90,
       lead_expiry_days         ?? 30,
       currency                 || 'INR',
       campaign_prefix          || 'CAMP',
       campaign_next            ?? 1001]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;
