// Finite scheduler (2026-11-30): per-unit hours, routing order, no overlap,
// working hours, due-day lateness, preview writes nothing.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = { centres: [], ops: [], writes: [] };
const client = {
  query: vi.fn(async (sql) => {
    const s = String(sql);
    if (/FROM work_centres/.test(s)) return { rows: state.centres };
    if (/FROM production_operations o\s+JOIN production_orders/.test(s) && /SELECT/.test(s.trim().slice(0, 10))) return { rows: state.ops };
    if (/INSERT INTO production_schedule_runs/.test(s)) { state.writes.push('run'); return { rows: [{ id: 77, run_no: 'SCH-T' }] }; }
    if (/UPDATE production_operations/.test(s)) { state.writes.push('update'); return { rows: [] }; }
    return { rows: [] };
  }),
  release: vi.fn(),
};
vi.mock('../config/db.js', () => ({ default: { connect: async () => client, query: vi.fn() } }));

const { finiteSchedule, placeWork, dayStartHour, isLate, dailyHours } =
  await import('../modules/production/productionScheduler.service.js');

const wc = (id, name, extra = {}) => ({ id, name, capacity_hours_per_day: 8, efficiency_pct: 100,
  working_days_per_week: 5, num_machines: 1, ...extra });
const op = (id, order, step, wcId, std, extra = {}) => ({
  id, production_order_id: order, step_no: step, operation: `Op ${id}`, work_centre_id: wcId,
  work_centre_name: `WC${wcId}`, std_time_hrs: std, setup_time_hrs: 0, status: 'pending', quantity_out: 0,
  production_order_no: `PO-${order}`, priority: 'medium', planned_start_date: null,
  quantity_planned: 1, quantity_completed: 0, due_date: null, ...extra });

// Monday 30 Nov 2026, 08:00 local.
const MON = new Date(2026, 10, 30, 8, 0, 0);

beforeEach(() => { state.centres = []; state.ops = []; state.writes = []; });

describe('placeWork / calendar', () => {
  it('starts at 09:00 for an 8 h day and spills into the next working day', () => {
    const { start, end } = placeWork(MON, 10, 8, 5);
    expect(start.getHours()).toBe(9);
    expect(end.getDate()).toBe(1);           // Tue 1 Dec
    expect(end.getHours()).toBe(11);         // 2 h into Tuesday
  });
  it('skips the weekend', () => {
    const fri = new Date(2026, 11, 4, 16, 0, 0);           // Fri 4 Dec 16:00
    const { end } = placeWork(fri, 3, 8, 5);
    expect(end.getDay()).toBe(1);                         // Monday
    expect(end.getHours()).toBe(11);
  });
  it('keeps long days inside the calendar day', () => {
    expect(dayStartHour(8)).toBe(9);
    expect(dayStartHour(16)).toBe(6);
    expect(dayStartHour(24)).toBe(0);
  });
  it('derates by efficiency', () => {
    expect(dailyHours({ capacity_hours_per_day: 8, efficiency_pct: 50 })).toBe(4);
  });
});

describe('isLate', () => {
  it('reads the due DATE as the end of that local day, not UTC midnight', () => {
    expect(isLate(new Date(2026, 11, 1, 10, 0), '2026-12-01')).toBe(false);
    expect(isLate(new Date(2026, 11, 2, 0, 30), '2026-12-01')).toBe(true);
    expect(isLate(new Date(2026, 11, 2), null)).toBe(false);
  });
});

describe('finiteSchedule', () => {
  it('multiplies std time by the open quantity and adds setup', async () => {
    state.centres = [wc(1, 'A')];
    state.ops = [op(1, 10, 10, 1, 2, { quantity_planned: 5, quantity_completed: 1, setup_time_hrs: 1 })];
    const r = await finiteSchedule({ companyId: 1, persist: false, now: MON });
    expect(r.scheduled[0].hours).toBe(9);   // 1 + 2 x 4
  });

  it('runs an order’s steps in routing order across work centres', async () => {
    state.centres = [wc(1, 'A'), wc(2, 'B')];
    state.ops = [op(1, 10, 10, 1, 4), op(2, 10, 20, 2, 2)];
    const r = await finiteSchedule({ companyId: 1, persist: false, now: MON });
    const [s10, s20] = [10, 20].map(n => r.scheduled.find(s => s.step_no === n));
    expect(s20.scheduled_start >= s10.scheduled_end).toBe(true);
  });

  it('never overlaps two operations on a single machine, and does not leave it idle', async () => {
    state.centres = [wc(1, 'A'), wc(2, 'B')];
    // Order 10 needs A then B; order 11 only needs B. B must not wait for order 10.
    state.ops = [op(1, 10, 10, 1, 4), op(2, 10, 20, 2, 2), op(3, 11, 10, 2, 3)];
    const r = await finiteSchedule({ companyId: 1, persist: false, now: MON });
    const onB = r.scheduled.filter(s => s.work_centre_id === 2).sort((a, b) => a.scheduled_start - b.scheduled_start);
    expect(onB[0].production_order_id).toBe(11);
    expect(onB[0].scheduled_start.getHours()).toBe(9);
    expect(onB[1].scheduled_start >= onB[0].scheduled_end).toBe(true);
    expect(onB.map(s => s.scheduled_seq)).toEqual([1, 2]);
  });

  it('uses parallel machines', async () => {
    state.centres = [wc(1, 'A', { num_machines: 2 })];
    state.ops = [op(1, 10, 10, 1, 4), op(2, 11, 10, 1, 4)];
    const r = await finiteSchedule({ companyId: 1, persist: false, now: MON });
    expect(r.scheduled[0].scheduled_start.getTime()).toBe(r.scheduled[1].scheduled_start.getTime());
  });

  it('applies the rule to conflicts, and puts in-progress work first', async () => {
    state.centres = [wc(1, 'A')];
    state.ops = [op(1, 10, 10, 1, 2, { due_date: '2026-12-20' }), op(2, 11, 10, 1, 2, { due_date: '2026-12-02' })];
    let r = await finiteSchedule({ companyId: 1, rule: 'edd', persist: false, now: MON });
    expect(r.scheduled.find(s => s.scheduled_seq === 1).production_order_id).toBe(11);

    state.ops[0].status = 'in_progress';
    r = await finiteSchedule({ companyId: 1, rule: 'edd', persist: false, now: MON });
    expect(r.scheduled.find(s => s.scheduled_seq === 1).production_order_id).toBe(10);
  });

  it('waits for a future planned start date', async () => {
    state.centres = [wc(1, 'A')];
    state.ops = [op(1, 10, 10, 1, 1, { planned_start_date: '2026-12-03' })];
    const r = await finiteSchedule({ companyId: 1, persist: false, now: MON });
    expect(r.scheduled[0].scheduled_start.getDate()).toBe(3);
  });

  it('flags late work and reports steps with no work centre', async () => {
    state.centres = [wc(1, 'A')];
    state.ops = [op(1, 10, 10, 1, 20, { due_date: '2026-11-30' }), op(2, 10, 20, null, 1)];
    const r = await finiteSchedule({ companyId: 1, persist: false, now: MON });
    expect(r.late_operations).toBe(1);
    expect(r.late_orders).toBe(1);
    expect(r.unscheduled).toHaveLength(1);
    expect(r.unscheduled[0].reason).toMatch(/No work centre/);
  });

  it('preview writes nothing; a committed run writes the run and the slots', async () => {
    state.centres = [wc(1, 'A')];
    state.ops = [op(1, 10, 10, 1, 1)];
    await finiteSchedule({ companyId: 1, persist: false, now: MON });
    expect(state.writes).toEqual([]);
    const r = await finiteSchedule({ companyId: 1, persist: true, now: MON });
    expect(r.run.id).toBe(77);
    expect(state.writes).toEqual(['run', 'update', 'update']);
  });
});
