/**
 * travelSpend.service.js — a project's travel cost "top to bottom" (26 Nov 26).
 *
 * The ONE calculation Project 360, Project Profitability and the project cost
 * roll-up use, so the three no longer disagree. Before this, Project 360 showed
 * the ESTIMATED budget of every non-rejected trip (pending ones included) from a
 * summary row nobody refreshed, while Profitability showed paid claims.
 *
 * A project's travel is:
 *   • every trip linked to the project, AND every trip linked to the project's
 *     opportunity — the sales visits made before the order existed;
 *   • company-borne expense claims filed without a trip but booked to the
 *     project (or its opportunity), e.g. local conveyance.
 *
 *   actual     paid company-borne claims + confirmed travel-desk bookings
 *   estimated  the budget of approved trips
 *   in_process claims submitted but not yet paid (company-borne)
 *
 * Each trip is placed in a stage by what it was for (travelPurpose.js): a trip
 * on the opportunity with no project link is Pre-sales whatever its type.
 */
import pool from '../shared/db.js';
import { stageSql } from './travelPurpose.js';

const OPEN_CLAIM = `ec.status NOT IN ('Draft','Paid','Closed','Manager Rejected','Accounts Rejected','Mgmt Rejected')`;
const STAGE_ORDER = ['Pre-sales', 'Execution', 'Procurement', 'After-sales', 'Internal', 'Other', 'Direct claims'];

export async function projectTravelSpend(projectId, companyId = null, db = pool) {
  const { rows: [p] } = await db.query(
    `SELECT id, opportunity_id FROM projects WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`,
    [Number(projectId), companyId]);
  if (!p) return null;
  const args = [p.id, p.opportunity_id ?? null];

  const { rows: trips } = await db.query(`
    WITH t AS (
      SELECT tr.* FROM travel_requests tr
       WHERE tr.project_id = $1 OR ($2::int IS NOT NULL AND tr.opportunity_id = $2))
    SELECT t.id, COALESCE(t.request_number, 'TR-' || t.id) AS request_number, t.travel_type, t.trip_for,
           CASE WHEN t.project_id IS NULL THEN 'Pre-sales' ELSE ${stageSql('t.trip_for')} END AS stage,
           t.destination, t.purpose, t.from_date, t.to_date, t.status, t.vendor_name, t.opportunity_ref,
           COALESCE(NULLIF(TRIM(CONCAT(e.first_name,' ',e.last_name)), ''), t.employee_name) AS employee_name,
           CASE WHEN t.status = 'Approved' THEN COALESCE(t.budget,0) ELSE 0 END AS estimated,
           COALESCE((SELECT SUM(ec.total_amount) FROM expense_claims ec WHERE ec.travel_request_id = t.id
                       AND ec.deleted_at IS NULL AND ec.borne_by = 'company' AND ec.status = 'Paid'), 0)
         + COALESCE((SELECT SUM(tb.amount) FROM travel_bookings tb WHERE tb.travel_request_id = t.id AND tb.status = 'Confirmed'), 0) AS actual,
           COALESCE((SELECT SUM(ec.total_amount) FROM expense_claims ec WHERE ec.travel_request_id = t.id
                       AND ec.deleted_at IS NULL AND ec.borne_by = 'company' AND ${OPEN_CLAIM}), 0) AS in_process
      FROM t LEFT JOIN employees e ON e.id = t.employee_id
     ORDER BY t.from_date DESC`, args);

  const { rows: [direct] } = await db.query(`
    SELECT COUNT(*) FILTER (WHERE ec.status = 'Paid')::int AS paid_count,
           COALESCE(SUM(ec.total_amount) FILTER (WHERE ec.status = 'Paid'), 0) AS actual,
           COALESCE(SUM(ec.total_amount) FILTER (WHERE ${OPEN_CLAIM}), 0) AS in_process
      FROM expense_claims ec
     WHERE ec.travel_request_id IS NULL AND ec.deleted_at IS NULL AND ec.borne_by = 'company'
       AND (ec.project_id = $1 OR ($2::int IS NOT NULL AND ec.opportunity_id = $2))`, args);

  const n = (v) => Number(v || 0);
  const stages = new Map();
  const types = new Map();
  for (const t of trips) {
    t.estimated = n(t.estimated); t.actual = n(t.actual); t.in_process = n(t.in_process);
    const live = !['Rejected', 'Cancelled'].includes(t.status);
    for (const [map, key] of [[stages, t.stage], [types, t.travel_type || 'Not set']]) {
      const g = map.get(key) || { trips: 0, estimated: 0, actual: 0, in_process: 0 };
      if (live) g.trips += 1;
      g.estimated += t.estimated; g.actual += t.actual; g.in_process += t.in_process;
      map.set(key, g);
    }
  }
  if (n(direct.actual) || n(direct.in_process)) {
    stages.set('Direct claims', { trips: 0, estimated: 0, actual: n(direct.actual), in_process: n(direct.in_process) });
  }
  const sum = (k) => [...stages.values()].reduce((s, g) => s + g[k], 0);
  return {
    project_id: p.id, opportunity_id: p.opportunity_id,
    actual: sum('actual'), estimated: sum('estimated'), in_process: sum('in_process'),
    trip_count: trips.filter(t => !['Rejected', 'Cancelled'].includes(t.status)).length,
    by_stage: [...stages.entries()].map(([stage, g]) => ({ stage, ...g }))
      .sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage)),
    by_type: [...types.entries()].map(([travel_type, g]) => ({ travel_type, ...g })).sort((a, b) => b.actual - a.actual || b.estimated - a.estimated),
    direct_claims: { count: direct.paid_count, actual: n(direct.actual), in_process: n(direct.in_process) },
    trips,
  };
}

/**
 * A customer's travel (27 Nov 26) — the figure CRM Account → "Visits & Travel"
 * and Customer 360 → "Travel Cost" both show. It used to be paid claims only
 * (AccountDetail) or the ESTIMATED budget of trips found through a lowercase
 * 'approved' status that never matches (Customer 360 — always empty).
 *
 * A customer's trips are those linked to the customer, to one of its
 * opportunities, or to one of its projects (by opportunity, else by the
 * project's customer name). Same actual / estimated / in_process rules as a
 * project. Direct claims (no trip) booked to the customer count too.
 *
 * `accountIds` — CRM account ids (travel_requests.customer_id points at accounts).
 */
export async function customerTravelSpend(accountIds, companyId = null, db = pool) {
  const ids = (accountIds || []).map(Number).filter(Number.isFinite);
  if (!ids.length) return { actual: 0, estimated: 0, in_process: 0, trip_count: 0, by_type: [], by_stage: [], direct_claims: { count: 0, actual: 0, in_process: 0 }, trips: [] };
  const args = [ids, companyId];
  const { rows: trips } = await db.query(`
    WITH acc AS (SELECT id, COALESCE(NULLIF(account_name,''), name) AS nm FROM accounts WHERE id = ANY($1::int[])),
         opp AS (SELECT o.id FROM opportunities o WHERE o.account_id IN (SELECT id FROM acc) AND o.deleted_at IS NULL),
         prj AS (SELECT p.id FROM projects p
                  WHERE p.deleted_at IS NULL AND ($2::int IS NULL OR p.company_id = $2)
                    AND (p.opportunity_id IN (SELECT id FROM opp)
                         OR (p.opportunity_id IS NULL AND crm_norm_name(p.customer_name) IN (SELECT crm_norm_name(nm) FROM acc)))),
         t AS (SELECT tr.* FROM travel_requests tr
                WHERE ($2::int IS NULL OR tr.company_id = $2)
                  AND (tr.customer_id IN (SELECT id FROM acc) OR tr.opportunity_id IN (SELECT id FROM opp)
                       OR tr.project_id IN (SELECT id FROM prj)))
    SELECT t.id, COALESCE(t.request_number, 'TR-' || t.id) AS request_number, t.travel_type, t.trip_for,
           ${stageSql('t.trip_for')} AS stage, t.project_number,
           t.destination, t.purpose, t.from_date, t.to_date, t.status, t.budget,
           COALESCE(NULLIF(TRIM(CONCAT(e.first_name,' ',e.last_name)), ''), t.employee_name) AS employee_name,
           CASE WHEN t.status = 'Approved' THEN COALESCE(t.budget,0) ELSE 0 END AS estimated,
           COALESCE((SELECT SUM(ec.total_amount) FROM expense_claims ec WHERE ec.travel_request_id = t.id
                       AND ec.deleted_at IS NULL AND ec.borne_by = 'company' AND ec.status = 'Paid'), 0)
         + COALESCE((SELECT SUM(tb.amount) FROM travel_bookings tb WHERE tb.travel_request_id = t.id AND tb.status = 'Confirmed'), 0) AS actual,
           COALESCE((SELECT SUM(ec.total_amount) FROM expense_claims ec WHERE ec.travel_request_id = t.id
                       AND ec.deleted_at IS NULL AND ec.borne_by = 'company' AND ${OPEN_CLAIM}), 0) AS in_process
      FROM t LEFT JOIN employees e ON e.id = t.employee_id
     ORDER BY t.from_date DESC NULLS LAST LIMIT 200`, args);

  const { rows: [direct] } = await db.query(`
    SELECT COUNT(*) FILTER (WHERE ec.status = 'Paid')::int AS paid_count,
           COALESCE(SUM(ec.total_amount) FILTER (WHERE ec.status = 'Paid'), 0) AS actual,
           COALESCE(SUM(ec.total_amount) FILTER (WHERE ${OPEN_CLAIM}), 0) AS in_process
      FROM expense_claims ec
     WHERE ec.travel_request_id IS NULL AND ec.deleted_at IS NULL AND ec.borne_by = 'company'
       AND ec.customer_id = ANY($1::int[]) AND ($2::int IS NULL OR ec.company_id = $2)`, args);

  const n = (v) => Number(v || 0);
  const group = (keyOf) => {
    const m = new Map();
    for (const t of trips) {
      const k = keyOf(t);
      const g = m.get(k) || { trips: 0, estimated: 0, actual: 0, in_process: 0 };
      if (!['Rejected', 'Cancelled'].includes(t.status)) g.trips += 1;
      g.estimated += t.estimated; g.actual += t.actual; g.in_process += t.in_process;
      m.set(k, g);
    }
    return m;
  };
  for (const t of trips) { t.estimated = n(t.estimated); t.actual = n(t.actual); t.in_process = n(t.in_process); }
  const byType = group(t => t.travel_type || 'Not set');
  const byStage = group(t => t.stage || 'Other');
  if (n(direct.actual) || n(direct.in_process)) {
    byStage.set('Direct claims', { trips: 0, estimated: 0, actual: n(direct.actual), in_process: n(direct.in_process) });
  }
  const tot = (k) => [...byStage.values()].reduce((s, g) => s + g[k], 0);
  return {
    actual: tot('actual'), estimated: tot('estimated'), in_process: tot('in_process'),
    trip_count: trips.filter(t => !['Rejected', 'Cancelled'].includes(t.status)).length,
    by_type: [...byType.entries()].map(([travel_type, g]) => ({ travel_type, ...g })).sort((a, b) => b.actual - a.actual || b.estimated - a.estimated),
    by_stage: [...byStage.entries()].map(([stage, g]) => ({ stage, ...g }))
      .sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage)),
    direct_claims: { count: direct.paid_count, actual: n(direct.actual), in_process: n(direct.in_process) },
    trips,
  };
}

/** Just the actual figure — for the cost roll-up and profitability. */
export async function projectTravelActual(projectId, companyId = null, db = pool) {
  const s = await projectTravelSpend(projectId, companyId, db);
  return s ? s.actual : 0;
}
