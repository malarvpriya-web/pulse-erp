// backend/src/modules/production/productionScheduler.service.js
/**
 * Finite scheduling: put operations in a sequence on a work centre, at a time.
 *
 * WHAT "PRODUCTION SCHEDULING" MEANT BEFORE
 * -----------------------------------------
 * A production order carried `planned_start_date` and `planned_end_date`, both
 * typed by whoever released it. Nothing sequenced the operations inside it, and
 * nothing checked whether the work centre those operations need was already
 * committed to something else at that hour.
 *
 * CRP measures load per bucket - it tells you a work centre is at 609% but not
 * which job to move. That is capacity PLANNING. This is capacity SCHEDULING:
 * each operation gets a start and an end on one machine, no two overlap, and
 * the steps of one order run in routing order.
 *
 * THE MODEL, STATED PLAINLY
 * -------------------------
 *   - Operation time = setup_time_hrs (from its routing step) + std_time_hrs x
 *     the quantity still to make. std_time_hrs is PER UNIT, the same reading
 *     costing and CRP use (2026-11-30: this file used to take it as the whole
 *     operation, so a 3-unit order was scheduled for a third of its real time).
 *   - Step N+1 of an order cannot start before step N ends (2026-11-30: each
 *     machine used to be queued on its own, so step 20 could start before 10).
 *   - An order does not start before its planned start date, if that is ahead.
 *   - A work centre runs `capacity_hours_per_day` hours on a working day,
 *     derated by `efficiency_pct` (and by labour, as CRP does), times
 *     `num_machines` parallel streams. An operation runs on one stream.
 *   - The working day starts at 09:00, or earlier for long days so the whole
 *     day fits before midnight (16 h -> 06:00-22:00; 24 h -> round the clock).
 *     Weekends off, from `working_days_per_week`. No holiday calendar: Pulse
 *     does not hold a manufacturing calendar.
 *
 * HOW THE SEQUENCE IS BUILT
 * -------------------------
 * Giffler-Thompson active-schedule dispatching. Among every order's next
 * step, find the one that could finish soonest; every other step competing
 * for that same work centre that could start before then is in conflict, and
 * the chosen rule (earliest due date / shortest operation / priority) picks
 * which goes first. An operation already in progress always goes first on its
 * machine. This never leaves a machine idle while a job it could run is
 * waiting, which plain one-order-at-a-time loading does.
 *
 * It is NOT an optimiser: it does not search for a better sequence than the
 * rule gives. `late_operations` says how many commitments the sequence misses,
 * and preview mode lets the planner compare rules before committing one.
 */
import pool from '../../config/db.js';
import { getProductionSettings } from './productionSettings.js';

const HOURS = 3600 * 1000;
const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v) || 0);

/**
 * End of the due day, local time. Due dates are DATE columns and come back as
 * 'YYYY-MM-DD' strings; `new Date('YYYY-MM-DD')` is UTC midnight, which would
 * mark an operation finishing at 10:00 IST on its due day as late.
 */
export function dueEnd(v) {
  if (!v) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(typeof v === 'string' ? v : '');
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999);
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

export function isLate(scheduledEnd, dueDate) {
  const due = dueEnd(dueDate);
  return !!(scheduledEnd && due && new Date(scheduledEnd) > due);
}

const dueMs = (v) => dueEnd(v)?.getTime() ?? Number.MAX_SAFE_INTEGER;
function priorityRank(p) {
  const order = { urgent: 0, critical: 0, high: 1, normal: 2, medium: 2, low: 3 };
  return order[String(p || 'normal').toLowerCase()] ?? 2;
}

export const SEQUENCING_RULES = {
  edd:      { label: 'Earliest due date', sort: (a, b) => dueMs(a.due_date) - dueMs(b.due_date) },
  spt:      { label: 'Shortest operation first', sort: (a, b) => num(a.hours) - num(b.hours) },
  priority: { label: 'Order priority, then due date',
              sort: (a, b) => (priorityRank(a.priority) - priorityRank(b.priority))
                           || (dueMs(a.due_date) - dueMs(b.due_date)) },
};

/** A work centre's daily productive capacity per machine stream, in hours. */
export function dailyHours(wc) {
  const base = num(wc.capacity_hours_per_day) || num(wc.shift_hours) || 8;
  const eff  = (num(wc.efficiency_pct) || 100) / 100;
  const machineHours = Math.min(24, base * eff);
  const operators = num(wc.num_operators);
  if (!operators) return machineHours;
  // Effective capacity is the lesser of machine and labour - the same rule CRP
  // applies, so the schedule cannot promise hours the capacity plan says do
  // not exist.
  const labourHours = operators * (num(wc.labour_hours_per_operator) || base)
                    * ((num(wc.labour_efficiency_pct) || 100) / 100);
  return Math.min(machineHours, labourHours / Math.max(1, num(wc.num_machines) || 1));
}

/** Hour of day the working day starts, chosen so the day ends by 22:00. */
export function dayStartHour(perDay) {
  if (perDay >= 22) return 0;
  return Math.max(0, Math.min(9, Math.floor(22 - perDay)));
}

function isWorkingDay(d, workingDaysPerWeek) {
  const dow = d.getDay();                     // 0 Sun .. 6 Sat
  const wd = num(workingDaysPerWeek) || 5;
  if (wd >= 7) return true;
  if (wd === 6) return dow !== 0;
  return dow !== 0 && dow !== 6;
}

const nextDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0);

/**
 * Place `hours` of work starting no earlier than `from`, inside working hours
 * only, and return {start, end}.
 */
export function placeWork(from, hours, perDay, workingDaysPerWeek, startHour = dayStartHour(perDay)) {
  let cursor = new Date(from);
  let remaining = hours;
  let start = null;
  let guard = 0;

  while (remaining > 1e-9 && guard++ < 3650) {
    if (!isWorkingDay(cursor, workingDaysPerWeek)) { cursor = nextDay(cursor); continue; }
    const dayStart = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate(), startHour, 0, 0);
    const dayEnd   = new Date(dayStart.getTime() + perDay * HOURS);
    if (cursor < dayStart) cursor = dayStart;
    if (cursor >= dayEnd) { cursor = nextDay(cursor); continue; }
    if (!start) start = new Date(cursor);
    const used = Math.min((dayEnd - cursor) / HOURS, remaining);
    cursor = new Date(cursor.getTime() + used * HOURS);
    remaining -= used;
    if (remaining > 1e-9) cursor = nextDay(cursor);
  }
  return { start: start || new Date(from), end: cursor };
}

/**
 * Machine hours an open operation still needs: setup (skipped once the step is
 * running) + std_time_hrs per unit x the quantity left to make. A zero-time
 * step still takes a minimum slice, so an unrouted step cannot hide a conflict.
 */
export function operationHours(o) {
  const done = Math.max(num(o.quantity_completed), num(o.quantity_out));
  const qty = Math.max(num(o.quantity_planned) - done, 0);
  const setup = String(o.status).toLowerCase() === 'in_progress' ? 0 : num(o.setup_time_hrs);
  return { qty, hours: Math.max(0.25, Math.round((setup + num(o.std_time_hrs) * qty) * 100) / 100) };
}

const OPEN_OP = `LOWER(COALESCE(o.status,'pending')) NOT IN ('completed','cancelled','skipped')`;
const OPEN_ORDER = `LOWER(COALESCE(p.status,'')) NOT IN ('completed','cancelled','closed','draft')`;
const DUE = `COALESCE(p.planned_end_date, so.promised_date, so.delivery_date, p.planned_start_date)`;

/**
 * Sequence every unfinished operation on every work centre.
 *
 * Returns the run summary plus the scheduled operations. Unless `persist` is
 * false (preview), writes `scheduled_seq`, `scheduled_start`, `scheduled_end`
 * and `scheduled_run_id` onto the operations so the shop floor sees the same
 * order the planner does.
 */
export async function finiteSchedule({
  companyId = null, horizonDays = 60, rule = 'edd', actor = {}, persist = true, now = new Date(),
  bufferMinutes = null,
} = {}) {
  const chosen = SEQUENCING_RULES[rule] ? rule : 'edd';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // One committed run at a time per company; two planners pressing the
    // button together would otherwise interleave their writes.
    if (persist) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`prod-schedule:${companyId ?? 'all'}`]);

    // Production → Settings "Buffer time between operations": the gap left
    // between one operation of an order finishing and its next one starting
    // (moving, setting down, paperwork). Read by nothing before 12 Dec 26.
    const bufferMin = bufferMinutes != null
      ? Math.max(0, Number(bufferMinutes) || 0)
      : (await getProductionSettings(client, companyId)).buffer_time_minutes;
    const bufferMs = bufferMin * 60000;

    const { rows: centres } = await client.query(`
      SELECT id, name, capacity_hours_per_day, shift_hours, efficiency_pct,
             working_days_per_week, num_machines, num_operators,
             labour_hours_per_operator, labour_efficiency_pct
        FROM work_centres
       WHERE ($1::int IS NULL OR company_id = $1)`, [companyId]);
    const centreById = new Map(centres.map(c => {
      const perDay = dailyHours(c);
      return [Number(c.id), { ...c, perDay, startHour: dayStartHour(perDay),
        streams: Math.max(1, num(c.num_machines) || 1) }];
    }));

    const { rows: ops } = await client.query(`
      SELECT o.id, o.production_order_id, o.step_no, o.operation, o.work_centre_id,
             COALESCE(wc.name, o.work_centre_name) AS work_centre_name,
             o.std_time_hrs, COALESCE(rs.setup_time_hrs, 0) AS setup_time_hrs,
             o.status, o.quantity_out,
             p.production_order_no, p.product_name, p.priority, p.planned_start_date,
             p.quantity_planned, p.quantity_completed,
             ${DUE} AS due_date
        FROM production_operations o
        JOIN production_orders p ON p.id = o.production_order_id
        LEFT JOIN routing_steps rs ON rs.id = o.routing_step_id
        LEFT JOIN work_centres wc ON wc.id = o.work_centre_id
        LEFT JOIN sales_orders so ON so.id = p.sales_order_id
       WHERE ($1::int IS NULL OR o.company_id = $1)
         AND ${OPEN_OP} AND ${OPEN_ORDER}
       ORDER BY o.production_order_id, o.step_no, o.id`, [companyId]);

    // Build one chain of steps per order.
    const chains = new Map();
    const unscheduled = [];
    for (const o of ops) {
      const { qty, hours } = operationHours(o);
      const op = { ...o, open_qty: qty, hours, in_progress: String(o.status).toLowerCase() === 'in_progress' };
      if (!o.work_centre_id || !centreById.has(Number(o.work_centre_id))) {
        unscheduled.push({ ...op, reason: o.work_centre_id ? 'Work centre not found' : 'No work centre on this step' });
        continue;
      }
      const k = Number(o.production_order_id);
      if (!chains.has(k)) {
        const ps = o.planned_start_date ? dueEnd(o.planned_start_date) : null;
        const release = ps ? new Date(ps.getFullYear(), ps.getMonth(), ps.getDate()) : now;
        chains.set(k, { ops: [], idx: 0, readyAt: release > now ? release : new Date(now) });
      }
      chains.get(k).ops.push(op);
    }

    const cursors = new Map([...centreById].map(([id, c]) => [id, Array.from({ length: c.streams }, () => new Date(now))]));
    const earliestStream = (wcId) => {
      const cs = cursors.get(wcId);
      let pick = 0;
      for (let i = 1; i < cs.length; i++) if (cs[i] < cs[pick]) pick = i;
      return pick;
    };
    const ruleSort = SEQUENCING_RULES[chosen].sort;

    const scheduled = [];
    const live = [...chains.values()];
    let guard = 0;
    while (guard++ < 100000) {
      // Every order's next step, with when it could start and finish now.
      const ready = [];
      for (const ch of live) {
        if (ch.idx >= ch.ops.length) continue;
        const op = ch.ops[ch.idx];
        const wcId = Number(op.work_centre_id);
        const wc = centreById.get(wcId);
        const stream = earliestStream(wcId);
        const from = new Date(Math.max(cursors.get(wcId)[stream], ch.readyAt));
        const slot = placeWork(from, op.hours, wc.perDay, wc.working_days_per_week, wc.startHour);
        ready.push({ ch, op, wcId, stream, ...slot });
      }
      if (!ready.length) break;

      let first = ready[0];
      for (const r of ready) if (r.end < first.end) first = r;
      const conflict = ready.filter(r => r.wcId === first.wcId && r.start < first.end);
      conflict.sort((a, b) => (Number(b.op.in_progress) - Number(a.op.in_progress))
                           || ruleSort(a.op, b.op)
                           || (a.start - b.start));
      const win = conflict[0];

      cursors.get(win.wcId)[win.stream] = win.end;
      win.ch.readyAt = new Date(win.end.getTime() + bufferMs);
      win.ch.idx += 1;
      scheduled.push({ ...win.op, scheduled_start: win.start, scheduled_end: win.end,
        stream: win.stream + 1, late: isLate(win.end, win.op.due_date) });
    }

    // Sequence number = position on its work centre, in time order.
    const byCentre = new Map();
    for (const s of scheduled) {
      const k = Number(s.work_centre_id);
      if (!byCentre.has(k)) byCentre.set(k, []);
      byCentre.get(k).push(s);
    }
    for (const list of byCentre.values()) {
      list.sort((a, b) => a.scheduled_start - b.scheduled_start || a.stream - b.stream);
      list.forEach((s, i) => { s.scheduled_seq = i + 1; });
    }

    const horizonEnd = new Date(now.getTime() + horizonDays * 24 * HOURS);
    let makespanEnd = now;
    let lateCount = 0;
    for (const s of scheduled) {
      s.beyond_horizon = s.scheduled_end > horizonEnd;
      if (s.late) lateCount++;
      if (s.scheduled_end > makespanEnd) makespanEnd = s.scheduled_end;
    }
    const lateOrders = new Set(scheduled.filter(s => s.late).map(s => s.production_order_id)).size;
    const makespanHours = Math.round(((makespanEnd - now) / HOURS) * 100) / 100;

    let run = null;
    if (persist) {
      const stamp = now.toISOString().slice(0, 10).replace(/-/g, '');
      const runNo = `SCH-${stamp}-${Math.floor(Math.random() * 9000 + 1000)}`;
      const { rows: [created] } = await client.query(`
        INSERT INTO production_schedule_runs
          (company_id, run_no, horizon_days, rule, operations_scheduled, work_centres,
           makespan_hours, late_operations, run_by, run_by_name)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [companyId, runNo, horizonDays, chosen, scheduled.length, byCentre.size,
         makespanHours, lateCount, actor.id ?? null, actor.name ?? 'System']);
      run = created;

      if (scheduled.length) {
        await client.query(`
          UPDATE production_operations o
             SET scheduled_seq = u.seq, scheduled_start = u.st, scheduled_end = u.en,
                 scheduled_run_id = $5, updated_at = NOW()
            FROM UNNEST($1::int[], $2::int[], $3::timestamptz[], $4::timestamptz[]) AS u(id, seq, st, en)
           WHERE o.id = u.id`,
          [scheduled.map(s => s.id), scheduled.map(s => s.scheduled_seq),
           scheduled.map(s => s.scheduled_start), scheduled.map(s => s.scheduled_end), run.id]);
      }
      // Open steps this run could not place (no work centre) must not keep a
      // slot from an earlier run.
      await client.query(`
        UPDATE production_operations o
           SET scheduled_seq = NULL, scheduled_start = NULL, scheduled_end = NULL, scheduled_run_id = NULL
         WHERE ($1::int IS NULL OR o.company_id = $1)
           AND o.scheduled_run_id IS NOT NULL AND o.scheduled_run_id <> $2
           AND ${OPEN_OP}`, [companyId, run.id]);
    }

    await client.query('COMMIT');
    return {
      run, rule: chosen, rule_label: SEQUENCING_RULES[chosen].label, preview: !persist,
      work_centres: byCentre.size, operations: scheduled.length,
      late_operations: lateCount, late_orders: lateOrders,
      makespan_hours: makespanHours,
      scheduled, unscheduled,
    };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/**
 * The committed schedule: latest run, its operations still open, each work
 * centre's working pattern (so a Gantt can draw shift hours), and the open
 * steps that could not be scheduled.
 */
export async function currentSchedule({ companyId = null } = {}) {
  const { rows: runs } = await pool.query(`
    SELECT * FROM production_schedule_runs
     WHERE ($1::int IS NULL OR company_id = $1)
     ORDER BY id DESC LIMIT 20`, [companyId]);
  const latest = runs[0] || null;

  const [opsRes, wcRes, unRes] = await Promise.all([
    latest ? pool.query(`
      SELECT o.id, o.production_order_id, o.operation, o.step_no, o.std_time_hrs,
             o.work_centre_id, COALESCE(wc.name, o.work_centre_name) AS work_centre_name, o.status,
             o.scheduled_seq, o.scheduled_start, o.scheduled_end, o.quantity_out,
             COALESCE(rs.setup_time_hrs, 0) AS setup_time_hrs,
             p.production_order_no, p.product_name, p.priority, p.status AS order_status,
             p.quantity_planned, p.quantity_completed,
             ${DUE} AS due_date
        FROM production_operations o
        JOIN production_orders p ON p.id = o.production_order_id
        LEFT JOIN routing_steps rs ON rs.id = o.routing_step_id
        LEFT JOIN work_centres wc ON wc.id = o.work_centre_id
        LEFT JOIN sales_orders so ON so.id = p.sales_order_id
       WHERE ($1::int IS NULL OR o.company_id = $1)
         AND o.scheduled_run_id = $2 AND ${OPEN_OP}
       ORDER BY o.work_centre_id, o.scheduled_seq
       LIMIT 2000`, [companyId, latest.id]) : { rows: [] },
    pool.query(`
      SELECT id, name, capacity_hours_per_day, shift_hours, efficiency_pct, working_days_per_week,
             num_machines, num_operators, labour_hours_per_operator, labour_efficiency_pct
        FROM work_centres WHERE ($1::int IS NULL OR company_id = $1) ORDER BY name`, [companyId]),
    pool.query(`
      SELECT o.id, o.production_order_id, o.operation, o.step_no, o.status,
             p.production_order_no, p.product_name
        FROM production_operations o
        JOIN production_orders p ON p.id = o.production_order_id
       WHERE ($1::int IS NULL OR o.company_id = $1)
         AND o.work_centre_id IS NULL AND ${OPEN_OP} AND ${OPEN_ORDER}
       ORDER BY p.production_order_no, o.step_no`, [companyId]),
  ]);

  const operations = opsRes.rows.map(r => ({ ...r, hours: operationHours(r).hours, late: isLate(r.scheduled_end, r.due_date) }));
  const work_centres = wcRes.rows.map(c => {
    const perDay = dailyHours(c);
    return { id: c.id, name: c.name, hours_per_day: Math.round(perDay * 100) / 100,
      day_start_hour: dayStartHour(perDay), working_days_per_week: num(c.working_days_per_week) || 5,
      machines: Math.max(1, num(c.num_machines) || 1) };
  });
  return {
    runs, latest_run: latest, operations, work_centres,
    unscheduled: unRes.rows.map(r => ({ ...r, reason: 'No work centre on this step' })),
    late_operations: operations.filter(r => r.late).length,
    rules: Object.entries(SEQUENCING_RULES).map(([id, r]) => ({ id, label: r.label })),
  };
}

/** The current queue for one work centre, in scheduled order. */
export async function sequenceWorkCentre({ workCentreId, companyId = null }) {
  const { rows } = await pool.query(`
    SELECT o.id, o.production_order_id, o.operation, o.step_no, o.std_time_hrs,
           o.scheduled_seq, o.scheduled_start, o.scheduled_end, o.status,
           p.production_order_no, p.priority,
           ${DUE} AS due_date
      FROM production_operations o
      JOIN production_orders p ON p.id = o.production_order_id
      LEFT JOIN sales_orders so ON so.id = p.sales_order_id
     WHERE o.work_centre_id = $1
       AND ($2::int IS NULL OR o.company_id = $2)
       AND ${OPEN_OP}
     ORDER BY o.scheduled_seq NULLS LAST, o.step_no`, [workCentreId, companyId]);
  return rows.map(r => ({ ...r, late: isLate(r.scheduled_end, r.due_date) }));
}
