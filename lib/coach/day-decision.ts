/**
 * When this morning's recovery check disagrees with today's session, the
 * athlete decides (2026-12-27). Pure: no database, no React.
 *
 * The home screen showed "Recovery Run" in large type and "Rest today" under
 * it: two systems, no answer, and the coach never learned what he did. Now the
 * app states the conflict, proposes changes, and applies the one he picks:
 *
 *   - Options are worked out in code, from the same readiness verdict the
 *     dashboard and the coach read. No AI call.
 *   - Nothing changes until he picks, with one exception he asked for: when
 *     skipping is a clear need and not a maybe, the COACH decides. That is
 *     `mustRest` (readiness.ts) or something he reports in the chat (fever,
 *     injury). The run is skipped, he is told why, and he can take it back.
 *   - The choice and the plan change are ONE write to `plan_json`, so the
 *     record and the calendar cannot disagree. `formatDayDecisions` puts it in
 *     the training state, which every coach surface already reads.
 */
import type { PlanData, PlanWeek, TrainingPlan, Workout } from '@/lib/db/types';
import { planSaysRest, type ReadinessLevel, type ReadinessVerdict, type RecoverySignals } from '@/lib/utils/readiness';
import type { ZoneBands } from '@/lib/utils/zones';
import { planStartDate } from '@/lib/utils/plan-start';
import { addDays, fmtDay, isSession, plannedKm, planDays, sessionKind, sundayOf, type PlanDay } from '@/lib/coach/visual-model';

export const DAY_CHOICES = ['rest', 'easy', 'move', 'keep'] as const;
export type DayChoice = (typeof DAY_CHOICES)[number];

export interface DayOption { choice: DayChoice; title: string; detail: string; recommended: boolean }

export interface DayConflict {
  day: string;
  verdict: Exclude<ReadinessLevel, 'GO'>;
  reasons: string[];
  /** "Recovery Run, 3 km, 25 min" */
  planned: string;
  hrv: number | null;
  hrvUsual: number | null;
  sleepHours: number | null;
  options: DayOption[];
  moveTo: string | null;
  /** The need is clear: the coach skips the session instead of asking. */
  mustRest: boolean;
}

/** What the plan held before the choice, so it can be put back. */
interface Undo {
  week: number;
  days: { name: string; before: Workout | null; after: Workout }[];
  km: number;
  climb: number;
}

export interface DayDecision {
  day: string;
  verdict: Exclude<ReadinessLevel, 'GO'>;
  reasons: string[];
  planned: string;
  choice: DayChoice;
  /** Who decided. Absent = the athlete. */
  by?: 'coach';
  /** The athlete took back the coach's rest before making this choice. */
  overruledCoach?: boolean;
  movedTo: string | null;
  decidedAt: string;
  undo?: Undo;
}

/** What the screens get: the open question, or the answer already given. */
export interface TodayAdvice { conflict: DayConflict | null; decision: Omit<DayDecision, 'undo'> | null }

const KEEP_DECISIONS = 60;
const text = (w: Workout) => [w.type, w.distance, w.duration].filter(Boolean).join(', ');
const hard = (w: Workout | undefined) => !!w && (!!w.strength || ['quality', 'hills', 'long', 'race'].includes(sessionKind(w.type)));
const daysOf = (plan: TrainingPlan) => planDays(planStartDate(plan).slice(0, 10), plan.plan_json?.weeks);

export function decisionFor(plan: TrainingPlan | null | undefined, day: string): DayDecision | null {
  return plan?.plan_json?.day_decisions?.find((d) => d.day === day) ?? null;
}

/** The first free day later this week. A hard session also needs easy days on both sides. */
function freeDay(days: Map<string, PlanDay>, today: string, w: Workout): string | null {
  const saturday = addDays(sundayOf(today), 6);
  for (let d = addDays(today, 1); d <= saturday; d = addDays(d, 1)) {
    if (isSession(days.get(d)?.workout)) continue;
    if (!hard(w)) return d;
    const before = addDays(d, -1);
    if ((before === today || !hard(days.get(before)?.workout)) && !hard(days.get(addDays(d, 1))?.workout)) return d;
  }
  return null;
}

/**
 * The open question for today, or null: no plan, nothing planned, already run,
 * already decided, a race, or a check that agrees with the session. "Keep it
 * easy" only disagrees with a session that is not easy.
 */
export function findConflict(
  plan: TrainingPlan | null | undefined,
  readiness: ReadinessVerdict | null | undefined,
  recovery: RecoverySignals | null | undefined,
  today: string,
  ranToday: boolean,
): DayConflict | null {
  if (!plan || !readiness || readiness.verdict === 'GO' || ranToday || decisionFor(plan, today)) return null;
  const days = daysOf(plan);
  const w = days.get(today)?.workout;
  if (!isSession(w) || planSaysRest(w.type)) return null;
  const kind = sessionKind(w.type), intense = kind === 'quality' || kind === 'hills';
  if (kind === 'race' || (readiness.verdict === 'EASY' && !intense)) return null;

  const rest = readiness.verdict === 'REST', moveTo = freeDay(days, today, w);
  const and = w.strength && !/strength/i.test(w.type) ? ' and the strength work' : '';
  const options: DayOption[] = [
    { choice: 'rest', title: 'Rest today', detail: `Skip the ${w.type}${and}. Nothing to make up later.`, recommended: rest },
  ];
  if (intense) options.push({ choice: 'easy', title: 'Run easy instead', detail: `${w.duration ? `${w.duration}, ` : ''}heart rate in Z1-Z2${w.strength ? ', no strength work' : ''}.`, recommended: !rest });
  if (moveTo) options.push({ choice: 'move', title: `Move it to ${fmtDay(moveTo)}`, detail: 'Rest today. That day is free in your plan.', recommended: false });
  options.push({ choice: 'keep', title: 'Do it as planned', detail: rest ? 'You feel fine and want to run. Stop if it feels wrong.' : 'Keep the full session.', recommended: false });
  // The suggestion, then running as planned, then the rest.
  const rank = (o: DayOption) => (o.recommended ? 0 : o.choice === 'keep' ? 1 : 2);
  options.sort((a, b) => rank(a) - rank(b));

  return {
    day: today, verdict: readiness.verdict, reasons: readiness.reasons, planned: text(w), options, moveTo,
    hrv: recovery?.hrv ?? null, hrvUsual: recovery?.hrvBaseline ?? null,
    mustRest: !!readiness.mustRest && plan.plan_json.rest_overruled !== today,
    sleepHours: typeof recovery?.sleepSecs === 'number' ? Math.round((recovery.sleepSecs / 3600) * 10) / 10 : null,
  };
}

/** What the coach concluded in the chat, in the same shape: only rest is on the table. Null when there is no session to skip. */
export function skipFor(plan: TrainingPlan, today: string, reason: string): DayConflict | null {
  const w = daysOf(plan).get(today)?.workout;
  if (!isSession(w)) return null;
  return {
    day: today, verdict: 'REST', reasons: [reason], planned: text(w), moveTo: null, mustRest: true, hrv: null, hrvUsual: null, sleepHours: null,
    options: [{ choice: 'rest', title: 'Rest today', detail: '', recommended: true }],
  };
}

const round1 = (n: number) => Math.round(n * 10) / 10;
function shiftTotals(week: PlanWeek, km: number, climb: number): PlanWeek {
  return {
    ...week,
    total_km: typeof week.total_km === 'number' ? Math.max(0, round1(week.total_km + km)) : week.total_km,
    total_elevation_gain_m: typeof week.total_elevation_gain_m === 'number' ? Math.max(0, week.total_elevation_gain_m + climb) : week.total_elevation_gain_m,
  };
}

/** The plan with the choice applied and recorded. Throws on an option that was not offered. */
export function applyChoice(plan: TrainingPlan, conflict: DayConflict, choice: DayChoice, bands: ZoneBands, now: Date, by: 'athlete' | 'coach' = 'athlete'): { planJson: PlanData; decision: DayDecision } {
  if (!conflict.options.some((o) => o.choice === choice)) throw new Error(`"${choice}" is not an option today`);
  const days = daysOf(plan), today = days.get(conflict.day)!, w = today.workout;
  const said = conflict.verdict === 'REST' ? 'rest' : 'keep it easy';
  const changes: { day: string; name: string; after: Workout }[] = [];
  let km = 0, climb = 0;

  if (choice === 'rest' || choice === 'move') {
    const what = choice === 'move' ? `You moved ${w.type} to ${fmtDay(conflict.moveTo!)}` : by === 'coach' ? `Your coach skipped this session. Planned was: ${conflict.planned}` : `You chose to rest. Planned was: ${conflict.planned}`;
    changes.push({ day: conflict.day, name: today.name, after: { type: 'Rest', description: by === 'coach' ? `${what}. ${conflict.reasons[0]}` : `${what}. That morning's check said ${said}.` } });
  }
  if (choice === 'rest') { km = -(plannedKm(w.distance) ?? 0); climb = -(w.elevation_gain_m ?? 0); }
  if (choice === 'move') {
    const name = new Date(`${conflict.moveTo}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
    changes.push({ day: conflict.moveTo!, name, after: w });
  }
  if (choice === 'easy') {
    climb = -(w.elevation_gain_m ?? 0);
    changes.push({ day: conflict.day, name: today.name, after: {
      type: 'Easy Run', duration: w.duration ?? '30 min',
      // Same width of Z1 the plans use ("Z1 (110-124)"), up to the top of Z2.
      target_hr: `Z1-Z2 (${bands.z2.low - 14}-${bands.z2.high})`,
      description: `Flat and conversational. Replaces ${conflict.planned}, because that morning's check said ${said}.`,
    } });
  }

  const decision: DayDecision = {
    day: conflict.day, verdict: conflict.verdict, reasons: conflict.reasons, planned: conflict.planned, choice,
    ...(by === 'coach' ? { by } : plan.plan_json.rest_overruled === conflict.day ? { overruledCoach: true } : {}),
    movedTo: choice === 'move' ? conflict.moveTo : null, decidedAt: now.toISOString(),
    undo: { week: today.week, km, climb, days: changes.map((c) => ({ name: c.name, before: days.get(c.day)?.workout ?? null, after: c.after })) },
  };
  const weeks = (plan.plan_json.weeks ?? []).map((week) => week.week_number !== today.week || !changes.length ? week
    : shiftTotals({ ...week, workouts: { ...week.workouts, ...Object.fromEntries(changes.map((c) => [c.name, c.after])) } }, km, climb));
  // Only the newest decision can be undone, so older ones drop that part.
  const older = (plan.plan_json.day_decisions ?? []).filter((d) => d.day !== conflict.day).slice(1 - KEEP_DECISIONS).map(withoutUndo);
  return { planJson: { ...plan.plan_json, weeks, day_decisions: [...older, decision] }, decision };
}

export function withoutUndo(d: DayDecision): Omit<DayDecision, 'undo'> {
  const copy = { ...d };
  delete copy.undo;
  return copy;
}

/** JSON with sorted keys: Postgres jsonb does not keep key order. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join()}]`;
  if (v && typeof v === 'object') return `{${Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${k}:${canon(x)}`).join()}}`;
  return JSON.stringify(v) ?? 'null';
}

/** The plan as it was before today's choice. Null when those days were edited since: undo must not erase that. */
export function undoChoice(plan: TrainingPlan, today: string): PlanData | null {
  const d = decisionFor(plan, today);
  if (!d?.undo) return null;
  const { week: n, days, km, climb } = d.undo;
  const week = plan.plan_json.weeks?.find((x) => x.week_number === n);
  if (!week || days.some((c) => canon(week.workouts?.[c.name]) !== canon(c.after))) return null;
  const workouts = { ...week.workouts };
  for (const c of days) if (c.before) workouts[c.name] = c.before; else delete workouts[c.name];
  const restored = shiftTotals({ ...week, workouts }, -km, -climb);
  return {
    ...plan.plan_json,
    ...(d.by === 'coach' ? { rest_overruled: today } : {}),
    weeks: plan.plan_json.weeks!.map((x) => (x === week ? restored : x)),
    day_decisions: plan.plan_json.day_decisions!.filter((x) => x !== d),
  };
}

const CHOSE = (d: DayDecision) => d.by === 'coach' ? 'was told to rest: YOU, the coach, skipped the session' : (d.overruledCoach ? "overruled the coach's decision to rest and " : '') + ({
  rest: 'chose to REST; the session was dropped, not postponed',
  easy: 'chose an EASY run instead',
  move: `MOVED it to ${d.movedTo ? fmtDay(d.movedTo) : 'another day'} and rested`,
  keep: 'chose to do it AS PLANNED',
}[d.choice]);
const oneLine = (d: Pick<DayDecision, 'verdict' | 'reasons'>) => `check said ${d.verdict} (${d.reasons[0] ?? 'no reason recorded'})`;

/** For the training state: what he decided lately, and today's open question. '' when there is neither. */
export function formatDayDecisions(plan: TrainingPlan | null | undefined, conflict: DayConflict | null, today: string, days = 14): string {
  const since = addDays(today, -days);
  const recent = (plan?.plan_json?.day_decisions ?? []).filter((d) => d.day >= since && d.day <= today);
  if (!recent.length && !conflict) return '';
  const lines = ['## DAY-OF DECISIONS (recovery check against the plan; a maybe is his to choose, a clear need to skip is yours to decide)'];
  for (const d of recent) lines.push(`- ${fmtDay(d.day)}${d.day === today ? ' (TODAY)' : ''}: ${oneLine(d)}. Planned: ${d.planned}. Athlete ${CHOSE(d)}.`);
  if (recent.length) lines.push('These changes are already in the plan. A day rested or moved this way is a decision, not a missed session: do not count it against adherence and do not ask for it to be made up.');
  if (conflict) {
    lines.push(
      `- TODAY, NOT DECIDED YET: ${oneLine(conflict)}, but the plan has ${conflict.planned}. ` +
      `The app is offering: ${conflict.options.map((o) => o.title + (o.recommended ? ' (recommended)' : '')).join('; ')}. ` +
      'If today comes up, name this conflict, recommend the same option, and say the choice is on the home screen. The decision is the athlete\'s.',
    );
  }
  return lines.join('\n');
}

/** One fact for the note written after a run. Null when no decision was made that day. */
export function decisionFact(plan: TrainingPlan | null | undefined, day: string): string | null {
  const d = decisionFor(plan, day);
  return d && `That morning the ${oneLine(d)}, with ${d.planned} planned. The athlete ${CHOSE(d)}.`;
}
