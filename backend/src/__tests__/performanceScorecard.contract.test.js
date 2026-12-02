/**
 * Appraisal marks out of 100 (2026-11-26): 50 system marks (goals, tasks,
 * attendance, leave, training — a part with no data is left out and the rest
 * scaled to 50) + 50 manager behaviour marks (1–5 stars per parameter).
 * Total / 20 = the suggested 1–5 final rating.
 */
import { describe, it, expect } from 'vitest';
import {
  achievementRating, systemMarksFrom, DEFAULT_SYSTEM_MARKS, combineSystem, behaviourMarks,
  behaviourParamsFrom, DEFAULT_BEHAVIOUR_PARAMS, totalMarks, ratingFromTotal, marksSettingsProblem, withManualMarks,
} from '../shared/performanceScorecard.js';

describe('achievementRating', () => {
  it.each([[100, 5], [90, 5], [89, 4], [75, 4], [74, 3], [60, 3], [59, 2], [40, 2], [39, 1], [0, 1]])(
    '%s%% → %s', (pct, mark) => expect(achievementRating(pct)).toBe(mark));
  it('no data is no mark', () => expect(achievementRating(null)).toBeNull());
});

describe('defaults', () => {
  it('system marks add up to 50', () => expect(Object.values(DEFAULT_SYSTEM_MARKS).reduce((a, b) => a + b, 0)).toBe(50));
  it('behaviour marks add up to 50 and include communication + team coordination', () => {
    expect(DEFAULT_BEHAVIOUR_PARAMS.reduce((a, p) => a + p.max, 0)).toBe(50);
    expect(DEFAULT_BEHAVIOUR_PARAMS.map((p) => p.key)).toEqual(expect.arrayContaining(['communication', 'team_coordination']));
  });
  it('settings keys are read; blank and negative fall back, 0 is kept', () => {
    expect(systemMarksFrom({})).toEqual(DEFAULT_SYSTEM_MARKS);
    expect(systemMarksFrom({ marks_goals: '25', marks_tasks: '', marks_attendance: -1, marks_training: 0 }))
      .toEqual({ ...DEFAULT_SYSTEM_MARKS, goals: 25, training: 0 });
  });
  it('a saved behaviour list replaces the defaults; an empty one does not', () => {
    expect(behaviourParamsFrom({ behaviour_params: [{ key: 'a', label: 'A', max: 50 }] })).toEqual([{ key: 'a', label: 'A', max: 50, hint: '' }]);
    expect(behaviourParamsFrom({ behaviour_params: [] })).toBe(DEFAULT_BEHAVIOUR_PARAMS);
  });
});

describe('marksSettingsProblem', () => {
  it('defaults are fine', () => expect(marksSettingsProblem({})).toBeNull());
  it('system must add up to 50', () => expect(marksSettingsProblem({ marks_goals: 40 })).toMatch(/must add up to 50/));
  it('behaviour must add up to 50', () => expect(marksSettingsProblem({ behaviour_params: [{ key: 'a', label: 'A', max: 40 }] })).toMatch(/must add up to 50/));
});

describe('combineSystem', () => {
  const parts = (g, t, a, l, tr) => ({
    goals: { max: 20, earned: g }, tasks: { max: 10, earned: t }, attendance: { max: 10, earned: a },
    leave: { max: 5, earned: l }, training: { max: 5, earned: tr },
  });
  it('sums the parts when all have data', () => expect(combineSystem(parts(16, 8, 10, 5, 2.5))).toBe(41.5));
  it('a part with no data is left out and the rest scaled to 50', () => {
    // goals 16/20 + attendance 10/10 + leave 5/5 = 31 / 35 × 50 = 44.3
    expect(combineSystem(parts(16, null, 10, 5, null))).toBe(44.3);
  });
  it('nothing measured → null', () => expect(combineSystem(parts(null, null, null, null, null))).toBeNull());
});

describe('behaviourMarks', () => {
  const P = [{ key: 'c', label: 'Communication', max: 30 }, { key: 't', label: 'Team coordination', max: 20 }];
  it('stars / 5 of each parameter', () => {
    const r = behaviourMarks(P, { c: 4, t: 5 });
    expect(r.rows.map((x) => x.marks)).toEqual([24, 20]);
    expect(r.total).toBe(44);
  });
  it('every parameter must be rated 1–5', () => {
    expect(behaviourMarks(P, { c: 4 }).error).toMatch(/Team coordination/);
    expect(behaviourMarks(P, { c: 6, t: 1 }).error).toMatch(/Communication/);
  });
});

describe('totalMarks / ratingFromTotal', () => {
  it('system + manager = /100, rating = total / 20', () => expect(totalMarks(41.5, 44)).toEqual({ total: 85.5, rating: 4.3 }));
  it('no system data → manager half doubled', () => expect(totalMarks(null, 40)).toEqual({ total: 80, rating: 4 }));
  it('never below 1', () => expect(ratingFromTotal(10)).toBe(1));
});

describe('withManualMarks — parts with no data are the manager\'s to mark', () => {
  const card = { parts: {
    goals: { label: 'Goals', max: 20, earned: 16 }, tasks: { label: 'Task completion', max: 10, earned: null },
    attendance: { label: 'Attendance & punctuality', max: 10, earned: 8 }, leave: { label: 'Leave', max: 5, earned: 4 },
    training: { label: 'Training completed', max: 5, earned: null },
  } };
  it('every no-data part needs 1–5 or not applicable', () => {
    expect(withManualMarks(card, {}).error).toMatch(/Task completion/);
    expect(withManualMarks(card, { tasks: 6, training: 'na' }).error).toMatch(/Task completion/);
  });
  it('stars / 5 of the part; not applicable is left out and the rest scaled to 50', () => {
    // 16 + 6 (3/5 of 10) + 8 + 4 = 34 / 45 × 50 = 37.8
    const r = withManualMarks(card, { tasks: 3, training: 'na' });
    expect(r.parts.tasks).toMatchObject({ earned: 6, manual: 3 });
    expect(r.system_marks).toBe(37.8);
  });
  it('parts that have data are never overridden', () => {
    expect(withManualMarks(card, { goals: 1, tasks: 5, training: 5 }).parts.goals.earned).toBe(16);
  });
});
