import pool from '../../shared/db.js';
import { sqlSalesOrderCounted } from '../../../shared/statusSets.js';

/*
 * ACHIEVED is worked out from sales orders, not typed: the orders the target's owner
 * created (sales_orders.created_by is a users.id → users.employee_id) in a status that
 * counts as a sale, dated inside the target's period (financial year April–March;
 * quarter 1 = Apr–Jun … 4 = Jan–Mar; a month of the FY), at the value before GST.
 * The same reading as salesIncentive.service.js (My Dashboard and the yearly incentive).
 * A row whose period cannot be read (old free-text period types) keeps its stored figure.
 */
export const PERIOD_START = `CASE LOWER(st.period_type)
    WHEN 'annual'    THEN make_date(st.period_year, 4, 1)
    WHEN 'monthly'   THEN CASE WHEN st.period_value BETWEEN 1 AND 12 THEN make_date(CASE WHEN st.period_value >= 4 THEN st.period_year ELSE st.period_year + 1 END, st.period_value, 1) END
    WHEN 'quarterly' THEN CASE WHEN st.period_value BETWEEN 1 AND 4 THEN make_date(CASE WHEN st.period_value = 4 THEN st.period_year + 1 ELSE st.period_year END, (ARRAY[4,7,10,1])[st.period_value], 1) END
  END`;
export const PERIOD_MONTHS = `CASE LOWER(st.period_type) WHEN 'annual' THEN 12 WHEN 'quarterly' THEN 3 WHEN 'monthly' THEN 1 END`;
/** The manager and everyone reporting to them, at any depth (cycle-safe: UNION). */
export const TEAM_OF = (managerCol) => `
    WITH RECURSIVE team(id) AS (
      SELECT ${managerCol}
      UNION
      SELECT e2.id FROM employees e2 JOIN team ON e2.reporting_manager_id = team.id
    ) SELECT id FROM team`;
const ACHIEVED_JOIN = `
  LEFT JOIN LATERAL (
    SELECT SUM(COALESCE(so.subtotal, so.total_amount, 0)) AS amount, COUNT(so.id)::int AS orders
      FROM sales_orders so
      LEFT JOIN users u ON u.id = so.created_by
     -- A person's target counts their orders; a manager's team target counts
     -- the orders of the manager and everyone under them (10 Dec 26); any other
     -- unowned (company / BU / region) target counts every order (3 Dec 26).
     WHERE (CASE WHEN st.owner_id IS NOT NULL THEN u.employee_id = st.owner_id
                 WHEN st.manager_id IS NOT NULL THEN u.employee_id IN (${TEAM_OF('st.manager_id')})
                 ELSE TRUE END)
       AND so.company_id = st.company_id AND so.deleted_at IS NULL
       AND ${sqlSalesOrderCounted('so.order_status')}
       AND (${PERIOD_START}) IS NOT NULL
       AND so.order_date >= (${PERIOD_START})
       AND so.order_date <  (${PERIOD_START}) + make_interval(months => ${PERIOD_MONTHS})
  ) ach ON true`;
const ACHIEVED = `(CASE WHEN (${PERIOD_START}) IS NULL THEN COALESCE(st.achieved_amount, 0) ELSE COALESCE(ach.amount, 0) END)`;

const salesTargetsRepository = {
  async findAll(filters = {}, companyId = null) {
    const { period_type, period_year, period_value } = filters;
    const params = [companyId];
    let where = `WHERE ($1::int IS NULL OR st.company_id = $1)`;
    let p = 2;

    if (period_type)  { where += ` AND st.period_type = $${p++}`;               params.push(period_type); }
    if (period_year)  { where += ` AND st.period_year = $${p++}`;               params.push(parseInt(period_year)); }
    if (period_value) { where += ` AND st.period_value = $${p++}`;              params.push(parseInt(period_value)); }

    const result = await pool.query(`
      SELECT
        st.id,
        st.period_type,
        st.period_year,
        st.period_value,
        st.target_amount,
        ${ACHIEVED}                                                          AS achieved_amount,
        st.currency,
        st.notes,
        st.target_orders,
        COALESCE(ach.orders, 0)                                              AS achieved_orders,
        st.owner_id,
        -- Team / business-unit targets have no single owner: name them by what
        -- they cover. They were dropped entirely by the inner join (3 Dec 26).
        COALESCE(e.name, NULLIF(CONCAT(e.first_name, ' ', e.last_name), ' '),
                 CASE WHEN st.target_type = 'regional' AND st.region IS NOT NULL THEN st.region || ' region' END,
                 st.team_name,
                 CASE WHEN m.id IS NOT NULL THEN TRIM(CONCAT(m.first_name, ' ', m.last_name)) || '''s team' END,
                 st.business_unit, st.region, 'Company')                     AS owner_name,
        st.manager_id,
        NULLIF(TRIM(CONCAT(m.first_name, ' ', m.last_name)), '')             AS manager_name,
        (SELECT COUNT(*) - 1 FROM (${TEAM_OF('st.manager_id')}) tm)::int     AS team_size,
        st.target_type,
        e.designation,
        ROUND(
          ${ACHIEVED} / NULLIF(st.target_amount, 0) * 100,
          1
        )                                                                     AS achievement_pct
      FROM sales_targets st
      LEFT JOIN employees e ON e.id = st.owner_id
      LEFT JOIN employees m ON m.id = st.manager_id
      ${ACHIEVED_JOIN}
      ${where}
        -- A person's target is shown while they work here; an unowned
        -- (team / BU / company) target always is.
        AND (st.owner_id IS NULL OR LOWER(e.status) IN ('active', 'probation'))
      ORDER BY achievement_pct DESC NULLS LAST
    `, params);
    return result.rows;
  },

  async getStats(filters = {}, companyId = null) {
    const { period_type, period_year, period_value } = filters;
    const params = [companyId];
    let where = `WHERE ($1::int IS NULL OR st.company_id = $1)`;
    let p = 2;

    // The year (10 Dec 26) counts every target of the FY — monthly, quarterly
    // and yearly ones (the FY's rows all carry its start year). It used to count
    // only targets set as yearly, so a salesperson with monthly targets added
    // nothing to the year. Month and quarter views keep their own period.
    const wholeYear = period_type === 'annual';
    if (period_type && !wholeYear) { where += ` AND st.period_type = $${p++}`;  params.push(period_type); }
    if (period_year)  { where += ` AND st.period_year = $${p++}`;  params.push(parseInt(period_year)); }
    if (period_value && !wholeYear) { where += ` AND st.period_value = $${p++}`; params.push(parseInt(period_value)); }
    // People who have left drop out, as on the list.
    where += ` AND (st.owner_id IS NULL OR EXISTS (SELECT 1 FROM employees eo WHERE eo.id = st.owner_id AND LOWER(eo.status) IN ('active', 'probation')))`;

    // Headline (9 Dec 26): a company / BU / team target (no single owner) is the
    // whole; personal targets are parts of it. Adding both counted the same
    // orders twice (₹6.6 Cr shown against a ₹5 Cr company target). When an
    // unowned target exists it IS the headline — its achieved figure already
    // counts every order in the period — otherwise the personal targets add up.
    // A manager's team target (10 Dec 26) is a PART, like a person's: it is
    // made of its members' targets, so it is never the headline nor added to it.
    const result = await pool.query(`
      WITH t AS (
        SELECT st.owner_id, st.target_amount, ${ACHIEVED} AS achieved,
               st.period_type, st.period_value,
               (st.owner_id IS NULL AND st.manager_id IS NULL) AS whole
          FROM sales_targets st
          ${ACHIEVED_JOIN}
          ${where}
      ), wp AS (
        -- Company-wide rows of the same period all count every order: take it
        -- once per period, then add the periods up.
        SELECT MAX(achieved) AS achieved FROM t WHERE whole GROUP BY period_type, period_value
      ), h AS (
        SELECT COUNT(DISTINCT owner_id)::int AS rep_count,
               BOOL_OR(whole)                AS has_company,
               SUM(target_amount) FILTER (WHERE whole)                AS company_target,
               (SELECT SUM(achieved) FROM wp)                         AS company_achieved,
               SUM(target_amount) FILTER (WHERE owner_id IS NOT NULL) AS personal_target,
               SUM(achieved)      FILTER (WHERE owner_id IS NOT NULL) AS personal_achieved
          FROM t
      )
      SELECT rep_count,
             COALESCE(CASE WHEN has_company THEN company_target   ELSE personal_target   END, 0) AS total_target,
             COALESCE(CASE WHEN has_company THEN company_achieved ELSE personal_achieved END, 0) AS total_achieved,
             ROUND(COALESCE(CASE WHEN has_company THEN company_achieved ELSE personal_achieved END, 0)
                   / NULLIF(CASE WHEN has_company THEN company_target ELSE personal_target END, 0) * 100, 1) AS team_achievement_pct,
             COALESCE(has_company, false) AS headline_is_company_target
        FROM h
    `, params);
    return result.rows[0] || { rep_count: 0, total_target: 0, total_achieved: 0, team_achievement_pct: 0 };
  },

  async upsert(data, companyId) {
    const { owner_id, period_type, period_year, period_value, target_amount, achieved_amount, notes, created_by } = data;
    const result = await pool.query(`
      INSERT INTO sales_targets
        (company_id, owner_id, period_type, period_year, period_value,
         target_amount, achieved_amount, notes, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (company_id, owner_id, period_type, period_year, period_value)
      DO UPDATE SET
        target_amount   = EXCLUDED.target_amount,
        achieved_amount = COALESCE(EXCLUDED.achieved_amount, sales_targets.achieved_amount),
        notes           = EXCLUDED.notes,
        updated_at      = NOW()
      RETURNING *
    `, [
      companyId,
      owner_id,
      period_type,
      parseInt(period_year),
      parseInt(period_value),
      target_amount,
      achieved_amount ?? 0,
      notes || null,
      created_by || null,
    ]);
    return result.rows[0];
  },

  /**
   * Month by month (10 Dec 26, owner: "is it calculating monthly too?"): every
   * target of the FY spread over its months — a quarterly target a third a
   * month, a yearly one a twelfth — and what was achieved in each month, by the
   * same rule as above (person → own orders; manager's team → the team's orders;
   * company / BU / region → every order). One line per target holder.
   */
  async monthGrid(fyStart, companyId = null) {
    const y = parseInt(fyStart, 10);
    const { rows } = await pool.query(`
      WITH cells AS (
        SELECT st.id, st.owner_id, st.manager_id, st.target_type, st.period_type,
               CASE WHEN st.owner_id IS NOT NULL THEN 'individual'
                    WHEN st.manager_id IS NOT NULL AND st.target_type = 'regional' THEN 'region'
                    WHEN st.manager_id IS NOT NULL THEN 'team' ELSE 'whole' END AS level,
               COALESCE(NULLIF(TRIM(CONCAT(e.first_name, ' ', e.last_name)), ''),
                        CASE WHEN st.target_type = 'regional' AND st.region IS NOT NULL
                             THEN st.region || ' region — ' || TRIM(CONCAT(m.first_name, ' ', m.last_name)) END,
                        st.team_name,
                        CASE WHEN m.id IS NOT NULL THEN TRIM(CONCAT(m.first_name, ' ', m.last_name)) || '''s team' END,
                        st.business_unit, st.region, 'Company') AS name,
               e.designation, st.company_id,
               gs::date AS month_start,
               st.target_amount / NULLIF(${PERIOD_MONTHS}, 0) AS amount
          FROM sales_targets st
          LEFT JOIN employees e ON e.id = st.owner_id
          LEFT JOIN employees m ON m.id = st.manager_id
          CROSS JOIN LATERAL generate_series((${PERIOD_START}), (${PERIOD_START}) + make_interval(months => ${PERIOD_MONTHS} - 1), interval '1 month') gs
         WHERE ($1::int IS NULL OR st.company_id = $1)
           AND (${PERIOD_START}) IS NOT NULL
           AND gs >= make_date($2, 4, 1) AND gs < make_date($2 + 1, 4, 1)
           AND (st.owner_id IS NULL OR LOWER(e.status) IN ('active', 'probation'))
      )
      SELECT c.*, to_char(c.month_start, 'YYYY-MM') AS month, COALESCE(a.amount, 0)::float AS achieved
        FROM cells c
        LEFT JOIN LATERAL (
          SELECT SUM(COALESCE(so.subtotal, so.total_amount, 0)) AS amount
            FROM sales_orders so
            LEFT JOIN users u ON u.id = so.created_by
           WHERE (CASE WHEN c.owner_id IS NOT NULL THEN u.employee_id = c.owner_id
                       WHEN c.manager_id IS NOT NULL THEN u.employee_id IN (${TEAM_OF('c.manager_id')})
                       ELSE TRUE END)
             AND so.company_id = c.company_id AND so.deleted_at IS NULL
             AND ${sqlSalesOrderCounted('so.order_status')}
             AND so.order_date >= c.month_start AND so.order_date < c.month_start + interval '1 month'
        ) a ON true`, [companyId, y]);

    const holders = new Map();
    for (const r of rows) {
      const k = `${r.level}:${r.owner_id ?? r.manager_id ?? r.name}`;
      const h = holders.get(k) || { level: r.level, name: r.name, designation: r.designation || null, periods: new Set(), months: {} };
      h.periods.add(r.period_type);
      const cell = h.months[r.month] || { target: 0, achieved: 0 };
      cell.target += Number(r.amount) || 0;
      cell.achieved = Number(r.achieved) || 0;       // the holder's orders in that month: the same whichever target row
      h.months[r.month] = cell;
      holders.set(k, h);
    }
    const r2 = (n) => Math.round(n * 100) / 100;
    const order = { whole: 0, region: 1, team: 2, individual: 3 };
    const months = Array.from({ length: 12 }, (_, i) => { const mm = ((3 + i) % 12) + 1; return `${i >= 9 ? y + 1 : y}-${String(mm).padStart(2, '0')}`; });
    const lines = [...holders.values()].map(h => {
      const cells = Object.fromEntries(Object.entries(h.months).map(([k, v]) => [k, { target: r2(v.target), achieved: r2(v.achieved) }]));
      const target = r2(Object.values(cells).reduce((s, v) => s + v.target, 0));
      const achieved = r2(Object.values(cells).reduce((s, v) => s + v.achieved, 0));
      return { level: h.level, name: h.name, designation: h.designation, periods: [...h.periods].join(' + '), months: cells, target, achieved };
    }).sort((a, b) => order[a.level] - order[b.level] || b.target - a.target);
    return { fy_start: y, months, lines };
  },

  async deleteById(id, companyId) {
    await pool.query(
      `DELETE FROM sales_targets WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`,
      [id, companyId]
    );
  },
};

export default salesTargetsRepository;
