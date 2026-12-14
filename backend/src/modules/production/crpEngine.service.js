// backend/src/modules/production/crpEngine.service.js
//
// Capacity Requirements Planning (CRP) engine — the capacity half of MRP II.
//
// For each work centre, over a bucketed horizon:
//   available = capacity_hours_per_day * working_days_in_bucket * eff% * machines
//   required  = firm operation load (std_time_hrs * order qty)
//             + optional MRP planned make-order load (routing setup + std*qty)
//   load%     = required / available ; flag buckets where required > available.
//
// Load is placed in the bucket of the order's planned start date (firm) or the
// planned order's start date (MRP planned). This is start-anchored CRP; finer
// operation-level scheduling is a later refinement.
//
// NOTE: routing_steps.std_time_hrs (and the std_time_hrs copied onto
// production_operations) is PER-UNIT — it is multiplied by order quantity for
// both costing (execution.routes.js) and here.

import pool from '../../config/db.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const num = (v) => (v === null || v === undefined || v === '' ? 0 : parseFloat(v)) || 0;
const addDays = (d, n) => new Date(d.getTime() + n * DAY_MS);
const isoDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
// Mon=0 … Sun=6
const workdayIndex = (d) => (d.getDay() + 6) % 7;

/**
 * Average load below which a work centre is reported as under-utilised.
 *
 * 40% is a judgement, not a law, and it is named here rather than buried in an
 * expression so it can be argued with. Below roughly this level a centre is
 * carrying fixed cost against work that could be consolidated elsewhere — which
 * is a question worth putting to a planner, not an instruction to close it.
 */
export const UNDER_UTILISED_PCT = 40;

/** Count working days within [start, end) given days-per-week (5=Mon-Fri, 6=+Sat, 7=all). */
function workingDaysInBucket(start, end, daysPerWeek) {
  let n = 0;
  for (let t = start.getTime(); t < end.getTime(); t += DAY_MS) {
    if (workdayIndex(new Date(t)) < daysPerWeek) n++;
  }
  return n;
}

export async function runCRP({ companyId, horizonDays = 84, bucketDays = 7,
  includePlanned = true, actor = {}, mrpRunId: explicitMrpRunId = null }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const today = new Date(new Date().toISOString().slice(0, 10));
    const horizonEnd = addDays(today, horizonDays);
    const scope = (col = 'company_id') => companyId != null ? `(${col} = ${Number(companyId)} OR ${col} IS NULL)` : 'TRUE';

    // ── Buckets ──
    const buckets = [];
    for (let i = 0, t = today.getTime(); t < horizonEnd.getTime(); i++, t += bucketDays * DAY_MS) {
      const bStart = new Date(t);
      const bEnd = new Date(Math.min(t + bucketDays * DAY_MS, horizonEnd.getTime()));
      buckets.push({ index: i, start: bStart, end: bEnd });
    }
    const bucketOf = (date) => {
      if (!date) return buckets[0];
      const d = new Date(date);
      if (d < today) return buckets[0];               // overdue -> first bucket
      if (d >= horizonEnd) return null;               // beyond horizon -> ignore
      const i = Math.floor((d.getTime() - today.getTime()) / (bucketDays * DAY_MS));
      return buckets[i] || null;
    };

    // ── Work centres ──
    const { rows: wcRows } = await client.query(`
      SELECT id, name, COALESCE(capacity_hours_per_day,8) capacity_hours_per_day,
             COALESCE(efficiency_pct,100) efficiency_pct,
             COALESCE(working_days_per_week,5) working_days_per_week,
             COALESCE(num_machines,1) num_machines,
             num_operators, labour_hours_per_operator, labour_efficiency_pct
        FROM work_centres WHERE ${scope()} AND COALESCE(status,'active') <> 'inactive'`);

    // load[wcId][bucketIndex] = { firm, planned, orders:Set, contributors:[] }
    const load = new Map();
    const cell = (wcId, bi) => {
      if (!load.has(wcId)) load.set(wcId, new Map());
      const m = load.get(wcId);
      if (!m.has(bi)) m.set(bi, { firm: 0, planned: 0, orders: new Set(), contributors: [] });
      return m.get(bi);
    };

    // ── Firm load: open production operations, qty-weighted by their order ──
    const { rows: ops } = await client.query(`
      SELECT op.id, op.operation, op.work_centre_id, op.std_time_hrs, op.status,
             po.id AS order_id, po.production_order_no,
             (COALESCE(po.quantity_planned,0) - COALESCE(po.quantity_completed,0)) AS remaining_qty,
             po.quantity_planned, po.planned_start_date, op.started_at
        FROM production_operations op
        JOIN production_orders po ON po.id = op.production_order_id
       WHERE ${scope('op.company_id')}
         AND op.status NOT IN ('completed','skipped')
         AND po.status NOT IN ('completed','cancelled')
         AND op.work_centre_id IS NOT NULL`);
    for (const o of ops) {
      const qty = Math.max(num(o.remaining_qty) > 0 ? num(o.remaining_qty) : num(o.quantity_planned), 0);
      const hrs = num(o.std_time_hrs) * qty;
      if (hrs <= 0) continue;
      const anchor = o.started_at || o.planned_start_date;
      const b = bucketOf(anchor);
      if (!b) continue;
      const c = cell(o.work_centre_id, b.index);
      c.firm += hrs;
      c.orders.add(o.order_id);
      if (c.contributors.length < 20)
        c.contributors.push({ type: 'firm', ref: o.production_order_no, op: o.operation, hours: Math.round(hrs * 100) / 100 });
    }

    // ── Planned load: latest MRP run's make planned-orders, via routing ──
    // The caller may name the run to plan against. "The latest run" is right for
    // a CRP launched on its own and wrong when MRP calls this straight after
    // committing: a concurrent run would then be planned against someone else's
    // plan.
    let mrpRunId = explicitMrpRunId;
    if (includePlanned) {
      const { rows: [lastMrp] } = explicitMrpRunId
        ? { rows: [{ id: explicitMrpRunId }] }
        : await client.query(
            // Skip finished what-if runs. During a scenario its own MRP run is
            // not tagged yet (tagging happens after both engines), so the
            // scenario's CRP still reads the scenario's MRP.
            `SELECT id FROM mrp_runs WHERE ${scope()} AND scenario_id IS NULL ORDER BY created_at DESC LIMIT 1`);
      if (lastMrp) {
        mrpRunId = lastMrp.id;
        const { rows: planned } = await client.query(`
          SELECT po.id, po.item_name, po.quantity, po.start_date, po.bom_id
            FROM mrp_planned_orders po
           WHERE po.run_id = $1 AND po.order_type = 'make' AND po.status IN ('planned','firmed')
             AND po.bom_id IS NOT NULL`, [lastMrp.id]);
        for (const p of planned) {
          const b = bucketOf(p.start_date);
          if (!b) continue;
          const { rows: steps } = await client.query(
            `SELECT work_centre_id, COALESCE(std_time_hrs,0) std_time_hrs, COALESCE(setup_time_hrs,0) setup_time_hrs, operation
               FROM routing_steps WHERE bom_id = $1 AND work_centre_id IS NOT NULL`, [p.bom_id]);
          for (const s of steps) {
            const hrs = num(s.setup_time_hrs) + num(s.std_time_hrs) * num(p.quantity);
            if (hrs <= 0) continue;
            const c = cell(s.work_centre_id, b.index);
            c.planned += hrs;
            c.orders.add(`P${p.id}`);
            if (c.contributors.length < 20)
              c.contributors.push({ type: 'planned', ref: p.item_name, op: s.operation, hours: Math.round(hrs * 100) / 100 });
          }
        }
      }
    }

    // ── Planned downtime ─────────────────────────────────────────────────────
    // A work centre booked out for maintenance has fewer hours that week. CRP
    // computed availability from a static capacity figure, so a machine under
    // service still showed a full week of capacity and the plan looked feasible
    // against hours that did not exist. This is the link that makes predictive
    // maintenance affect capacity rather than sit beside it.
    const downtime = new Map();   // `${wcId}:${bucketIndex}` -> hours lost
    try {
      const { rows: dts } = await client.query(`
        SELECT work_centre_id, start_at, end_at, COALESCE(hours_lost,0) AS hours_lost,
               COALESCE(probability_pct,100) AS probability_pct
          FROM work_centre_downtime
         WHERE ${scope()} AND end_at >= $1 AND start_at <= $2
           AND COALESCE(status,'booked') <> 'cancelled'`,
        [today.toISOString(), horizonEnd.toISOString()]);
      for (const d of dts) {
        const b = bucketOf(d.start_at);
        if (!b) continue;
        // An unplanned-risk entry carries a probability; a booked service is
        // certain. Weighting by probability keeps a 30%-likely breakdown from
        // removing capacity as if it had already happened.
        const hrs = num(d.hours_lost) * (num(d.probability_pct) / 100);
        const key = `${d.work_centre_id}:${b.index}`;
        downtime.set(key, (downtime.get(key) || 0) + hrs);
      }
    } catch (e) { /* table optional pre-migration */ }

    // ── Assemble load grid + KPIs ──
    const rows = [];
    let overloaded = 0, peak = 0, totReq = 0, totAvail = 0;
    for (const wc of wcRows) {
      for (const b of buckets) {
        const wd = workingDaysInBucket(b.start, b.end, wc.working_days_per_week);
        const machineHours = num(wc.capacity_hours_per_day) * wd * (num(wc.efficiency_pct) / 100) * (wc.num_machines || 1);
        // Labour is a constraint, not a footnote: a centre with four machines and
        // one operator has one operator's worth of capacity. Effective capacity
        // is the lesser of the two, which is what a bottleneck actually is.
        const labourHours = wc.num_operators
          ? (parseInt(wc.num_operators, 10) || 0) * num(wc.labour_hours_per_operator || wc.capacity_hours_per_day)
            * wd * (num(wc.labour_efficiency_pct || 100) / 100)
          : null;
        const lost = downtime.get(`${wc.id}:${b.index}`) || 0;
        const constraintType = labourHours !== null && labourHours < machineHours ? 'labour' : 'machine';
        const available = Math.max(0,
          (labourHours === null ? machineHours : Math.min(machineHours, labourHours)) - lost);
        const c = load.get(wc.id)?.get(b.index) || { firm: 0, planned: 0, orders: new Set(), contributors: [] };
        const required = c.firm + c.planned;
        const loadPct = available > 0 ? (required / available) * 100 : (required > 0 ? 999 : 0);
        const over = required > available + 1e-6 && required > 0;
        if (over) overloaded++;
        if (loadPct > peak) peak = loadPct;
        totReq += required; totAvail += available;
        rows.push({
          work_centre_id: wc.id, work_centre_name: wc.name, bucket_index: b.index,
          bucket_start: b.start, bucket_end: b.end,
          available_hours: Math.round(available * 100) / 100,
          machine_available_hours: Math.round(machineHours * 100) / 100,
          labour_available_hours: labourHours === null ? null : Math.round(labourHours * 100) / 100,
          constraint_type: constraintType,
          downtime_hours: Math.round(lost * 100) / 100,
          firm_hours: Math.round(c.firm * 100) / 100,
          planned_hours: Math.round(c.planned * 100) / 100,
          required_hours: Math.round(required * 100) / 100,
          load_pct: Math.round(loadPct * 10) / 10,
          order_count: c.orders.size, is_overloaded: over, contributors: c.contributors,
        });
      }
    }

    // ── Persist ──
    const runNo = `CRP-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(Math.random() * 9000 + 1000)}`;
    const { rows: [run] } = await client.query(`
      INSERT INTO crp_runs (company_id, run_no, horizon_days, bucket_days, bucket_type, include_planned,
        mrp_run_id, work_centre_count, bucket_count, overloaded_count, peak_load_pct,
        total_required_hrs, total_available_hrs, params, run_by, run_by_name, completed_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW()) RETURNING *`,
      [companyId ?? null, runNo, horizonDays, bucketDays, bucketDays === 7 ? 'week' : (bucketDays === 1 ? 'day' : 'custom'),
       includePlanned, mrpRunId, wcRows.length, buckets.length, overloaded,
       Math.round(peak * 10) / 10, Math.round(totReq * 100) / 100, Math.round(totAvail * 100) / 100,
       JSON.stringify({ bucketDays, includePlanned }), actor.id ?? null, actor.name ?? 'System']);

    for (const r of rows) {
      await client.query(`
        INSERT INTO crp_load (run_id, company_id, work_centre_id, work_centre_name, bucket_index,
          bucket_start, bucket_end, available_hours, required_hours, firm_hours, planned_hours,
          load_pct, order_count, is_overloaded, contributors,
          machine_available_hours, labour_available_hours, constraint_type)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [run.id, companyId ?? null, r.work_centre_id, r.work_centre_name, r.bucket_index,
         isoDate(r.bucket_start), isoDate(r.bucket_end), r.available_hours, r.required_hours,
         r.firm_hours, r.planned_hours, r.load_pct, r.order_count, r.is_overloaded,
         JSON.stringify(r.contributors),
         r.machine_available_hours, r.labour_available_hours, r.constraint_type]);
    }

    // ── Bottlenecks, under-utilisation, and telling somebody ──────────────────
    //
    // The run already computed all three of these and threw two of them away.
    // `is_bottleneck` existed on work_centres and nothing ever set it;
    // under-utilisation was "derivable from load %", which means nobody derived
    // it; and an overload set a boolean on a row in a table no one watches.
    //
    // A capacity constraint that only a person looking at the CRP screen can
    // discover is not a control. It is a report.
    const perCentre = new Map();
    for (const r of rows) {
      const k = r.work_centre_id;
      if (!perCentre.has(k)) perCentre.set(k, { name: r.work_centre_name, peak: 0, sum: 0, n: 0, over: 0 });
      const s = perCentre.get(k);
      s.peak = Math.max(s.peak, r.load_pct);
      s.sum += r.load_pct; s.n += 1;
      if (r.is_overloaded) s.over += 1;
    }

    const bottlenecks = [], underUtilised = [];
    for (const [id, s] of perCentre) {
      const avg = s.n ? s.sum / s.n : 0;
      const isBottleneck = s.peak >= 100;
      // Under-utilised is judged on the AVERAGE, not the peak: a centre that is
      // idle for eleven weeks and swamped in the twelfth is a scheduling
      // problem, not spare capacity, and calling it spare invites someone to
      // take the capacity away.
      const isUnder = !isBottleneck && avg < UNDER_UTILISED_PCT && s.n > 0;
      if (isBottleneck) bottlenecks.push({ work_centre_id: id, name: s.name, peak_load_pct: Math.round(s.peak * 10) / 10, overloaded_buckets: s.over });
      if (isUnder)      underUtilised.push({ work_centre_id: id, name: s.name, avg_load_pct: Math.round(avg * 10) / 10, threshold_pct: UNDER_UTILISED_PCT });
      await client.query(
        `UPDATE work_centres SET is_bottleneck = $2, updated_at = NOW() WHERE id = $1`,
        [id, isBottleneck]).catch(() => {});
    }

    if (bottlenecks.length) {
      // Addressed to the people who can act on it, not broadcast: production
      // and inventory managers for this company.
      const { rows: recipients } = await client.query(`
        SELECT DISTINCT u.id
          FROM users u
          JOIN user_roles ur ON ur.user_id = u.id
          JOIN roles r       ON r.id = ur.role_id
         WHERE ($1::int IS NULL OR u.company_id = $1)
           AND LOWER(COALESCE(r.code, r.role_name)) IN ('admin','super_admin','production','production_manager','plant_head')
         LIMIT 25`, [companyId ?? null]).catch(() => ({ rows: [] }));

      for (const u of recipients) {
        for (const b of bottlenecks) {
          await client.query(`
            INSERT INTO notifications (user_id, title, message, module_name, reference_id, notification_type)
            VALUES ($1,$2,$3,'production',$4,'CAPACITY_OVERLOAD_ALERT')`,
            [u.id,
             `Capacity overload: ${b.name}`,
             `${b.name} peaks at ${b.peak_load_pct}% of available hours across ${b.overloaded_buckets} bucket(s) in CRP run ${run.run_no}. Releases into this work centre will not fit as planned.`,
             run.id]).catch(() => {});
        }
      }
    }

    await client.query('COMMIT');
    return {
      run, load: rows,
      buckets: buckets.map(b => ({ index: b.index, start: isoDate(b.start), end: isoDate(b.end) })),
      workCentres: wcRows,
      bottlenecks, under_utilised: underUtilised,
    };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
