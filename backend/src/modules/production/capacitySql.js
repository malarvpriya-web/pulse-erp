// backend/src/modules/production/capacitySql.js
//
// ONE definition of work-centre load and capacity, as SQL fragments, so every
// screen shows the same figure as Capacity (CRP) and the Production Schedule.
//
// Before 12 Dec 26 four screens disagreed:
//   • the dashboard's Resource Utilization card summed std_time_hrs over every
//     routing step of every BOM (draft ones too — the status test sat in a LEFT
//     JOIN's ON clause, so it filtered nothing) — no orders involved at all;
//   • the batch list's "hours required" and the work-centre day schedule summed
//     std_time_hrs as if it were the whole operation. It is PER UNIT.
//
// Operation time = setup (from its routing step; none once the operation is
// running) + std_time_hrs × units still to make. Same as
// productionScheduler.service.js operationHours() and the CRP engine.
//
// Fragments expect: production_operations AS o, production_orders AS p,
// routing_steps AS rs (LEFT JOIN rs ON rs.id = o.routing_step_id), work_centres AS w.

/** Hours of work still left on one operation. */
export const REMAINING_OP_HOURS = `(
  CASE WHEN LOWER(COALESCE(o.status,'')) = 'in_progress' THEN 0 ELSE COALESCE(rs.setup_time_hrs, 0) END
  + COALESCE(o.std_time_hrs, 0) * GREATEST(COALESCE(p.quantity_planned, 0) - COALESCE(o.quantity_out, 0), 0)
)`;

/** Hours one operation takes for the whole order (setup + per-unit × planned qty). */
export const FULL_OP_HOURS = `(
  COALESCE(rs.setup_time_hrs, 0) + COALESCE(o.std_time_hrs, 0) * COALESCE(p.quantity_planned, 0)
)`;

/** Operation still to do, on an order still open. */
export const OPEN_OP_ON_OPEN_ORDER = `
  LOWER(COALESCE(o.status,'pending')) NOT IN ('completed','cancelled','skipped')
  AND LOWER(COALESCE(p.status,'')) IN ('planned','released','in_progress','on_hold')`;

/** Productive hours a work centre offers per day: hours × efficiency × machines (CRP formula). */
export const DAILY_CAPACITY = `(
  COALESCE(w.capacity_hours_per_day, 8)
  * COALESCE(w.efficiency_pct, 100) / 100.0
  * GREATEST(COALESCE(w.num_machines, 1), 1)
)`;

/** ... and per week. */
export const WEEKLY_CAPACITY = `(${DAILY_CAPACITY} * COALESCE(w.working_days_per_week, 5))`;
