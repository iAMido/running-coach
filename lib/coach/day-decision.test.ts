import { describe, expect, test } from 'bun:test';
import type { TrainingPlan, Workout } from '@/lib/db/types';
import type { ReadinessVerdict } from '@/lib/utils/readiness';
import { buildRunFacts, checkNote } from '@/lib/ai/run-reaction';
import { computeReadiness } from '@/lib/utils/readiness';
import { readSkip, stripSkip } from './chat-skip';
import { applyChoice, decisionFact, decisionFor, findConflict, formatDayDecisions, skipFor, undoChoice } from './day-decision';

// Sunday 27 December 2026 opens week 2.
const SUN = '2026-12-27', MON = '2026-12-28', TUE = '2026-12-29';
const bands = { z1: { low: 0, high: 124 }, z2: { low: 124, high: 143 }, z3: { low: 143, high: 155 }, z4: { low: 155, high: 168 }, z5: { low: 168, high: 181 }, z6: { low: 181, high: 191 } };
const hills: Workout = { type: 'Short Hills', distance: '5 km', duration: '45 min', target_hr: 'Z4 (155-168)', elevation_gain_m: 100, steps: [{ kind: 'steady', min: 45 }], strength: { name: 'Calves', exercises: [] } as unknown as Workout['strength'] };
const plan = (over: Record<string, Workout> = {}): TrainingPlan => ({
  id: 'p', user_id: 'u', plan_type: 'x', duration_weeks: 2, status: 'active', start_date: '2026-12-20', current_week_num: 1,
  plan_json: { weeks: [
    { week_number: 1, phase: 'a', focus: '', total_km: 10, workouts: {} },
    { week_number: 2, phase: 'a', focus: '', total_km: 19, total_elevation_gain_m: 150, workouts: {
      Sunday: { type: 'Recovery Run', distance: '3 km', duration: '25 min', target_hr: 'Z1 (110-124)' }, Monday: hills, Tuesday: { type: 'Rest' },
      Wednesday: { type: 'Easy Run', distance: '4 km' }, Friday: { type: 'Long Run', distance: '7 km' }, ...over } },
  ] },
});
const rest: ReadinessVerdict = { verdict: 'REST', reasons: ['HRV low two days.', 'Take the day off.'], usedRecoveryData: true };
const easy: ReadinessVerdict = { verdict: 'EASY', reasons: ['Short sleep.'], usedRecoveryData: true };
const now = new Date('2026-12-27T06:00:00Z');
const find = (p: TrainingPlan, r = rest, day = SUN, ran = false) => findConflict(p, r, null, day, ran);
const take = (p: TrainingPlan, c: Parameters<typeof applyChoice>[2], r = rest, day = SUN) => ({ ...p, plan_json: applyChoice(p, find(p, r, day)!, c, bands, now).planJson });

describe('findConflict', () => {
  test('rest against an easy run is a conflict, rest suggested first', () => {
    const c = find(plan())!;
    expect(c.planned).toBe('Recovery Run, 3 km, 25 min');
    expect(c.options.map((o) => o.choice)).toEqual(['rest', 'keep', 'move']);
    expect(c.options.filter((o) => o.recommended).map((o) => o.choice)).toEqual(['rest']);
    expect(c.moveTo).toBe(TUE);
  });
  test('"keep it easy" only disagrees with a session that is not easy', () => {
    expect(find(plan(), easy)).toBeNull();
    expect(find(plan(), easy, MON)!.options[0]).toMatchObject({ choice: 'easy', recommended: true });
  });
  test('silent when there is nothing to decide', () => {
    expect(find(plan(), { ...rest, verdict: 'GO' })).toBeNull();
    expect(find(plan(), rest, SUN, true)).toBeNull();
    expect(find(plan(), rest, TUE)).toBeNull();
    expect(find(plan({ Sunday: { type: 'Race 10K' } }))).toBeNull();
    expect(findConflict(null, rest, null, SUN, false)).toBeNull();
  });
  test('a hard session never lands beside another hard one', () => {
    // Tuesday has easy Wednesday after it; Thursday and Saturday touch the long run.
    expect(find(plan(), rest, MON)!.moveTo).toBe(TUE);
    expect(find(plan({ Tuesday: { type: 'Easy Run' } }), rest, MON)!.moveTo).toBeNull();
  });
});

describe('applyChoice', () => {
  test('rest drops the session and its km', () => {
    const w = take(plan(), 'rest').plan_json.weeks![1];
    expect(w.workouts.Sunday.type).toBe('Rest');
    expect(w.total_km).toBe(16);
  });
  test('move keeps the whole session, steps and strength, and the totals', () => {
    const w = take(plan(), 'move', rest, MON).plan_json.weeks![1];
    expect(w.workouts.Monday.type).toBe('Rest');
    expect(w.workouts.Tuesday).toEqual(hills);
    expect([w.total_km, w.total_elevation_gain_m]).toEqual([19, 150]);
  });
  test('easy replaces the session: no climb, no steps, no strength, label matches bpm', () => {
    const w = take(plan(), 'easy', easy, MON).plan_json.weeks![1];
    expect(w.workouts.Monday).toMatchObject({ type: 'Easy Run', duration: '45 min', target_hr: 'Z1-Z2 (110-143)' });
    expect(w.workouts.Monday.steps ?? w.workouts.Monday.strength ?? null).toBeNull();
    expect(w.total_elevation_gain_m).toBe(50);
  });
  test('keep records the choice and changes no session', () => {
    const p = plan(), after = take(p, 'keep');
    expect(after.plan_json.weeks).toEqual(p.plan_json.weeks);
    expect(decisionFor(after, SUN)!.choice).toBe('keep');
    expect(find(after)).toBeNull();
  });
  test('an option that was not offered is refused', () => {
    expect(() => take(plan(), 'easy')).toThrow();
  });
});

describe('undo', () => {
  test('puts everything back, also after jsonb reordered the keys', () => {
    for (const c of ['rest', 'move', 'keep'] as const) {
      const p = plan(), after = take(p, c);
      const reordered = JSON.parse(JSON.stringify(after), (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v);
      expect(undoChoice(reordered, SUN)).toEqual({ ...p.plan_json, day_decisions: [] });
    }
  });
  test('refuses when the day was edited since, and on another day', () => {
    const after = take(plan(), 'rest');
    after.plan_json.weeks![1].workouts.Sunday = { type: 'Easy Run' };
    expect(undoChoice(after, SUN)).toBeNull();
    expect(undoChoice(take(plan(), 'rest'), MON)).toBeNull();
  });
});

describe('what the coach is told', () => {
  test('an open conflict and a decision both reach the text; nothing means nothing', () => {
    const p = plan();
    const open = formatDayDecisions(p, find(p), SUN);
    expect(open).toContain('NOT DECIDED YET');
    expect(open).toContain('Rest today (recommended)');
    const made = formatDayDecisions(take(p, 'rest'), null, SUN);
    expect(made).toContain('chose to REST');
    expect(made).toContain('Recovery Run, 3 km');
    expect(formatDayDecisions(p, null, SUN)).toBe('');
    expect(formatDayDecisions(take(p, 'rest'), null, '2027-02-01')).toBe('');
  });
  test('the run note knows, and may not push for more', () => {
    const fact = decisionFact(take(plan(), 'keep'), SUN)!;
    const facts = buildRunFacts({ distanceKm: 3, durationMin: 25, avgHr: 105, zoneBands: bands, plannedWorkout: { type: 'Recovery Run', target_hr: 'Z1 (110-124)' }, morningDecision: fact });
    expect(facts.text).toContain('AS PLANNED');
    expect(checkNote('3 km at 105. Push harder next time.', facts)).not.toEqual([]);
    expect(decisionFact(plan(), SUN)).toBeNull();
  });
});

describe('a clear need: the coach decides', () => {
  const low = { hrv: 44, hrvPrevious: 45, hrvPreviousIsConsecutive: true, hrvTwoDaysBefore: 46, hrvBaseline: 57, hrvSd: 7, restingHr: 52, restingHrBaseline: 53, sleepSecs: 7 * 3600, ageDays: 0 };
  const check = (over: object, fatigueScore: number | null = null) => computeReadiness({ fatigueScore, todaysWorkout: { type: 'Easy Run' }, recovery: { ...low, ...over } });
  test('three low mornings, or two plus a second signal; never two alone or an old reading', () => {
    expect(check({}).mustRest).toBe(true);
    expect(check({}).reasons[0]).toContain('three days running');
    expect(check({ hrvTwoDaysBefore: 60 })).toMatchObject({ verdict: 'REST', mustRest: false });
    expect(check({ hrvTwoDaysBefore: null }).mustRest).toBe(false);
    expect(check({ hrvTwoDaysBefore: 60, sleepSecs: 4.5 * 3600 }).mustRest).toBe(true);
    expect(check({ hrvTwoDaysBefore: 60, restingHr: 59 }).mustRest).toBe(true);
    expect(check({ ageDays: 1 })).toMatchObject({ verdict: 'REST', mustRest: false });
    expect(check({ hrvPrevious: 60 }, 8).mustRest).toBe(true);
    expect(check({ hrv: 58 }, 8)).toMatchObject({ verdict: 'REST', mustRest: false });
  });
  test('recorded as the coach\'s; once taken back it is not decided again', () => {
    const p = plan(), must = { ...rest, mustRest: true };
    const done = { ...p, plan_json: applyChoice(p, find(p, must)!, 'rest', bands, now, 'coach').planJson };
    expect(formatDayDecisions(done, null, SUN)).toContain('YOU, the coach, skipped');
    const back = { ...p, plan_json: undoChoice(done, SUN)! };
    expect(back.plan_json.weeks).toEqual(p.plan_json.weeks);
    expect(find(back, must)!.mustRest).toBe(false);
    expect(formatDayDecisions(take(back, 'keep', must), null, SUN)).toContain("overruled the coach's decision");
    // The next day is a new question.
    expect(find(back, must, MON)!.mustRest).toBe(true);
  });
  test('the chat coach can skip today, also after he had chosen to run', () => {
    const p = take(plan(), 'keep');
    const after = applyChoice(p, skipFor(p, SUN, 'Fever since last night.')!, 'rest', bands, now, 'coach').planJson;
    expect(after.day_decisions).toHaveLength(1);
    expect(after.weeks![1].workouts.Sunday).toMatchObject({ type: 'Rest' });
    expect(skipFor(plan(), TUE, 'x')).toBeNull();
  });
  test('the skip tag is read once and never shown', () => {
    const t = 'Stay in bed.\n<skip_today>Fever of 38.5</skip_today>';
    expect(readSkip(t)).toBe('Fever of 38.5');
    expect(stripSkip(t).trim()).toBe('Stay in bed.');
    expect(readSkip('Take it easy.')).toBeNull();
    expect(readSkip('<skip_today> </skip_today>')).toBeNull();
    expect(stripSkip('Rest. <skip_today>cut off').trim()).toBe('Rest.');
  });
});
