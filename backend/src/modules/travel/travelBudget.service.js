/**
 * travelBudget.service.js — travel budgets and overspend alerts (27 Nov 26).
 *
 * A budget (travel_budgets, migration 20261127000001) covers one project,
 * customer, supplier, department, or the whole company, for a period.
 *
 * How much of it is used, over trips that START inside the period:
 *   actual     paid company-borne claims + confirmed bookings (as everywhere)
 *   committed  approved trips' budget not yet spent: GREATEST(budget − actual, 0)
 *   used       actual + committed
 * For a project / customer, company-borne claims filed WITHOUT a trip but booked
 * to it (local conveyance) count as actual too, dated by the expense.
 *
 * Which trips belong to a budget:
 *   project    trip on the project, or on the project's opportunity (pre-sales)
 *   customer   trip for the customer (travel_requests.customer_id → accounts)
 *   vendor     supplier visit to the vendor
 *   department the traveller's department on the trip
 *   company    every trip
 *
 * Alerts: when `used` crosses alert_pct and again at 100 %, the travel /
 * finance desks are notified once per crossing (alerted_level). A budget with
 * block_over refuses to APPROVE a trip that would take it over 100 %.
 */
import pool from '../shared/db.js';
import notificationsRepository from '../notifications/repositories/notifications.repository.js';
import { TRAVEL_ALL_ROLES } from './travelAccess.js';

export const SCOPES = ['project', 'customer', 'vendor', 'department', 'company'];

const n = (v) => Number(v || 0);

// The trip filter for one budget row `b` (alias tr; employees alias e).
function scopeSql(b, params) {
  const p = (v) => { params.push(v); return `$${params.length}`; };
  switch (b.scope_type) {
    case 'project':
      return `(tr.project_id = ${p(b.project_id)}
               OR tr.opportunity_id = (SELECT opportunity_id FROM projects WHERE id = ${p(b.project_id)}))`;
    case 'customer':   return `tr.customer_id = ${p(b.customer_id)}`;
    case 'vendor':     return `tr.vendor_id = ${p(b.vendor_id)}`;
    case 'department': return `COALESCE(tr.department, e.department) = ${p(b.department)}`;
    default:           return 'TRUE';
  }
}
function directClaimSql(b, params) {
  const p = (v) => { params.push(v); return `$${params.length}`; };
  if (b.scope_type === 'project') return `ec.project_id = ${p(b.project_id)}`;
  if (b.scope_type === 'customer') return `ec.customer_id = ${p(b.customer_id)}`;
  if (b.scope_type === 'department') return `ec.department = ${p(b.department)}`;
  if (b.scope_type === 'company') return 'TRUE';
  return null;   // a supplier visit is always a trip
}

/** used / actual / committed for one budget row. */
export async function budgetUsage(b, db = pool) {
  const params = [b.company_id ?? null, b.period_from, b.period_to];
  const scope = scopeSql(b, params);
  const { rows: [t] } = await db.query(`
    WITH trips AS (
      SELECT tr.id, tr.status, COALESCE(tr.budget, 0) AS budget,
             COALESCE((SELECT SUM(ec.total_amount) FROM expense_claims ec WHERE ec.travel_request_id = tr.id
                         AND ec.deleted_at IS NULL AND ec.borne_by = 'company' AND ec.status = 'Paid'), 0)
           + COALESCE((SELECT SUM(tb.amount) FROM travel_bookings tb WHERE tb.travel_request_id = tr.id AND tb.status = 'Confirmed'), 0) AS actual
        FROM travel_requests tr LEFT JOIN employees e ON e.id = tr.employee_id
       WHERE ($1::int IS NULL OR tr.company_id = $1)
         AND tr.from_date BETWEEN $2::date AND $3::date
         AND tr.status NOT IN ('Rejected', 'Cancelled', 'Pending')
         AND ${scope})
    SELECT COUNT(*)::int AS trips, COALESCE(SUM(actual), 0) AS actual,
           COALESCE(SUM(CASE WHEN status = 'Approved' THEN GREATEST(budget - actual, 0) ELSE 0 END), 0) AS committed
      FROM trips`, params);
  let direct = 0;
  const dParams = [b.company_id ?? null, b.period_from, b.period_to];
  const dScope = directClaimSql(b, dParams);
  if (dScope) {
    const { rows: [d] } = await db.query(`
      SELECT COALESCE(SUM(ec.total_amount), 0) AS actual FROM expense_claims ec
       WHERE ec.travel_request_id IS NULL AND ec.deleted_at IS NULL AND ec.borne_by = 'company' AND ec.status = 'Paid'
         AND ($1::int IS NULL OR ec.company_id = $1)
         AND COALESCE(ec.expense_date, ec.claim_date) BETWEEN $2::date AND $3::date AND ${dScope}`, dParams);
    direct = n(d.actual);
  }
  const actual = n(t.actual) + direct;
  const committed = n(t.committed);
  const used = actual + committed;
  const amount = n(b.amount);
  return {
    trips: t.trips, actual, committed, used, remaining: amount - used,
    used_pct: amount > 0 ? Math.round((used / amount) * 1000) / 10 : 0,
    state: used > amount ? 'over' : used >= amount * (n(b.alert_pct) / 100) ? 'warning' : 'ok',
  };
}

/** Budgets that apply to a trip (by its links, its department and its start date). */
export async function budgetsForTrip(trip, db = pool) {
  const { rows } = await db.query(`
    SELECT tb.* FROM travel_budgets tb
     WHERE tb.deleted_at IS NULL AND ($1::int IS NULL OR tb.company_id = $1)
       AND $2::date BETWEEN tb.period_from AND tb.period_to
       AND (  tb.scope_type = 'company'
           OR (tb.scope_type = 'project'  AND (tb.project_id = $3
                 OR (SELECT opportunity_id FROM projects WHERE id = tb.project_id) = $4))
           OR (tb.scope_type = 'customer' AND tb.customer_id = $5)
           OR (tb.scope_type = 'vendor'   AND tb.vendor_id = $6)
           OR (tb.scope_type = 'department'
               AND tb.department = COALESCE($7::text, (SELECT department FROM employees WHERE id = $8))))`,
    [trip.company_id ?? null, String(trip.from_date || '').slice(0, 10) || null,
     trip.project_id ?? null, trip.opportunity_id ?? null, trip.customer_id ?? null,
     trip.vendor_id ?? null, trip.department ?? null, trip.employee_id ?? null]);
  return rows;
}

const scopeLabel = async (b, db = pool) => {
  const one = async (sql, id) => (await db.query(sql, [id])).rows[0]?.name;
  switch (b.scope_type) {
    case 'project':  return `Project ${await one(`SELECT CONCAT_WS(' — ', COALESCE(project_number, project_code), project_name) AS name FROM projects WHERE id = $1`, b.project_id) || b.project_id}`;
    case 'customer': return `Customer ${await one(`SELECT COALESCE(NULLIF(account_name,''), name) AS name FROM accounts WHERE id = $1`, b.customer_id) || b.customer_id}`;
    case 'vendor':   return `Supplier ${await one(`SELECT COALESCE(NULLIF(vendor_name,''), name) AS name FROM vendors WHERE id = $1`, b.vendor_id) || b.vendor_id}`;
    case 'department': return `Department ${b.department}`;
    default: return 'Company';
  }
};
export { scopeLabel };

/**
 * What this trip does to each budget it falls under. `extra` is the amount the
 * decision would add (a Pending trip's budget when approving it; 0 otherwise).
 */
export async function tripBudgetImpact(trip, extra = 0, db = pool) {
  const out = [];
  for (const b of await budgetsForTrip(trip, db)) {
    const u = await budgetUsage(b, db);
    const after = u.used + n(extra);
    out.push({
      budget_id: b.id, scope_type: b.scope_type, label: await scopeLabel(b, db),
      period_from: b.period_from, period_to: b.period_to, amount: n(b.amount), alert_pct: b.alert_pct,
      block_over: b.block_over, used: u.used, after, after_pct: n(b.amount) ? Math.round((after / n(b.amount)) * 1000) / 10 : 0,
      over: after > n(b.amount), warning: after >= n(b.amount) * (b.alert_pct / 100),
    });
  }
  return out;
}

/**
 * Re-check the budgets a trip touches and notify the desks on a NEW crossing
 * (alert_pct, then 100 %). Never throws — alerts must not block the action.
 */
export async function checkBudgetAlerts(trip, db = pool) {
  try {
    for (const b of await budgetsForTrip(trip, db)) {
      const u = await budgetUsage(b, db);
      const level = u.used > n(b.amount) ? 100 : u.used >= n(b.amount) * (b.alert_pct / 100) ? b.alert_pct : 0;
      if (level === b.alerted_level) continue;
      await db.query('UPDATE travel_budgets SET alerted_level = $1, updated_at = NOW() WHERE id = $2', [level, b.id]);
      if (level < b.alerted_level) continue;   // dropped back (a trip cancelled) — just record it
      const label = await scopeLabel(b, db);
      const fmtRs = (v) => `₹${Math.round(v).toLocaleString('en-IN')}`;
      const title = level === 100 ? `Travel budget exceeded — ${label}` : `Travel budget at ${u.used_pct}% — ${label}`;
      const message = `${label}: ${fmtRs(u.used)} used (${fmtRs(u.actual)} spent + ${fmtRs(u.committed)} on approved trips) of ${fmtRs(n(b.amount))} for ${String(b.period_from).slice(0, 10)} to ${String(b.period_to).slice(0, 10)}.`;
      const { rows: users } = await db.query(`
        SELECT DISTINCT u.id FROM users u
          JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
         WHERE LOWER(r.code) = ANY($1::text[]) AND u.is_active = TRUE
           -- the runtime company is user_scope, not users.company_id
           AND ($2::int IS NULL OR u.company_id = $2
                OR EXISTS (SELECT 1 FROM user_scope us WHERE us.user_id = u.id AND us.company_id = $2))`,
        [TRAVEL_ALL_ROLES.filter(r => !['hr', 'hr_manager'].includes(r)), b.company_id ?? null]);
      for (const usr of users) {
        await notificationsRepository.create({
          user_id: usr.id, title, message, module_name: 'travel', notification_type: 'budget_alert',
        }).catch(() => {});
      }
    }
  } catch (err) {
    console.error('[travel-budget] alert check failed:', err.message);
  }
}

export default { budgetUsage, budgetsForTrip, tripBudgetImpact, checkBudgetAlerts, SCOPES };
