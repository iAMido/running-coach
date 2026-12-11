/**
 * Shapes the connector returns (pure, tested). Compact on purpose: every
 * field costs the model context, and a raw `runs` row carries ~40 columns.
 * Null is passed through as null: "not measured" must never read as 0.
 */

import type { Lap, PlanWeek, Run, Workout } from '@/lib/db/types';
import { userDateStr } from '@/lib/utils/user-time';

const DAY_MS = 86_400_000;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const r1 = (n: number | null | undefined) => (n == null || Number.isNaN(Number(n)) ? null : Math.round(Number(n) * 10) / 10);
const num = (n: unknown): number | null => (n == null || n === '' || Number.isNaN(Number(n)) ? null : Number(n));

/** Day of week (0 = Sunday) of a YYYY-MM-DD string. */
export const dow = (iso: string) => new Date(`${iso}T12:00:00Z`).getUTCDay();
export const addDays = (iso: string, days: number) =>
  new Date(Date.parse(`${iso}T12:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
/** The Sunday that starts the week containing `iso`. */
export const sundayOf = (iso: string) => addDays(iso, -dow(iso));

/** "5:32" from 5.533 min/km. */
export function paceStr(minPerKm: number | null | undefined): string | null {
  if (minPerKm == null || !Number.isFinite(minPerKm) || minPerKm <= 0) return null;
  let m = Math.floor(minPerKm);
  let s = Math.round((minPerKm - m) * 60);
  if (s === 60) { m += 1; s = 0; }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export interface RunSummary {
  id: string;
  /** Local (Israel) date. */
  date: string;
  /** Local start time, HH:MM. */
  start_time: string;
  name: string | null;
  type: string | null;
  distance_km: number | null;
  duration_min: number | null;
  pace_min_km: string | null;
  grade_adjusted_pace_min_km: string | null;
  avg_hr: number | null;
  max_hr: number | null;
  elevation_gain_m: number | null;
  elevation_loss_m: number | null;
  cadence_spm: number | null;
  decoupling_pct: number | null;
  trimp: number | null;
  /** Percent of time per HR zone (Z1..Z6), when the run has a HR stream. */
  hr_zones_pct: Record<string, number> | null;
  treadmill: boolean;
  source: string | null;
}

export function summarizeRun(run: Run): RunSummary {
  const at = new Date(run.date);
  const zones: Record<string, number> = {};
  for (const z of [1, 2, 3, 4, 5, 6] as const) {
    const v = num(run[`pct_z${z}` as keyof Run]);
    if (v != null) zones[`z${z}`] = Math.round(v);
  }
  return {
    id: run.id,
    date: userDateStr(at),
    start_time: at.toLocaleTimeString('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' }),
    name: run.workout_name ?? null,
    type: run.run_type ?? null,
    distance_km: r1(run.distance_km),
    duration_min: r1(run.duration_min),
    pace_min_km: run.avg_pace_str ?? paceStr(num(run.avg_pace_min_km)),
    grade_adjusted_pace_min_km: paceStr(num(run.gap_pace_min_km)),
    avg_hr: num(run.avg_hr),
    max_hr: num(run.max_hr),
    elevation_gain_m: num(run.elevation_gain_m),
    elevation_loss_m: num(run.elevation_loss_m),
    cadence_spm: num(run.cadence_spm),
    decoupling_pct: r1(num(run.decoupling_pct)),
    trimp: r1(num(run.trimp)),
    hr_zones_pct: Object.keys(zones).length ? zones : null,
    treadmill: run.is_treadmill === true,
    source: run.data_source ?? null,
  };
}

export function summarizeLap(l: Lap) {
  return {
    lap: l.lap_number,
    distance_km: r1(num(l.distance_km)),
    duration_sec: num(l.duration_sec),
    pace_min_km: l.avg_pace_str ?? null,
    grade_adjusted_pace_min_km: paceStr(num(l.gap_pace_min_km)),
    avg_hr: num(l.avg_hr),
    max_hr: num(l.max_hr),
    elevation_gain_m: num(l.elevation_gain_m),
    cadence_spm: num(l.cadence_spm),
  };
}

export interface WeekVolume {
  week_start: string;
  week_end: string;
  /** False for the week in progress: its totals are real but not comparable. */
  complete: boolean;
  runs: number;
  distance_km: number;
  duration_hours: number;
  /** Null when no run that week measured climb. */
  elevation_gain_m: number | null;
  longest_run_km: number | null;
}

/**
 * Sunday-Saturday weeks (the app's week everywhere), newest first, including
 * empty weeks so a missed week shows as 0 runs rather than disappearing.
 */
export function weeklyVolume(
  runs: Pick<Run, 'date' | 'distance_km' | 'duration_min' | 'elevation_gain_m'>[],
  weeks: number,
  today: string,
): WeekVolume[] {
  const thisSunday = sundayOf(today);
  const out: WeekVolume[] = [];
  const index = new Map<string, WeekVolume>();
  for (let i = 0; i < weeks; i++) {
    const start = addDays(thisSunday, -7 * i);
    const w: WeekVolume = {
      week_start: start, week_end: addDays(start, 6), complete: i > 0,
      runs: 0, distance_km: 0, duration_hours: 0, elevation_gain_m: null, longest_run_km: null,
    };
    out.push(w);
    index.set(start, w);
  }
  for (const run of runs) {
    const w = index.get(sundayOf(userDateStr(new Date(run.date))));
    if (!w) continue;
    const km = num(run.distance_km) ?? 0;
    w.runs += 1;
    w.distance_km += km;
    w.duration_hours += (num(run.duration_min) ?? 0) / 60;
    const gain = num(run.elevation_gain_m);
    if (gain != null) w.elevation_gain_m = (w.elevation_gain_m ?? 0) + gain;
    w.longest_run_km = Math.max(w.longest_run_km ?? 0, km);
  }
  for (const w of out) {
    w.distance_km = r1(w.distance_km) ?? 0;
    w.duration_hours = r1(w.duration_hours) ?? 0;
    w.longest_run_km = r1(w.longest_run_km);
    if (w.elevation_gain_m != null) w.elevation_gain_m = Math.round(w.elevation_gain_m);
  }
  return out;
}

/** One planned day, flattened; steps and strength are summarised, not dumped. */
export function summarizeWorkout(day: string, date: string, w: Workout | undefined) {
  if (!w) return { day, date, type: 'Rest' };
  const steps = Array.isArray(w.steps) && w.steps.length
    ? w.steps.map((s) => {
        const len = s.min != null ? `${s.min} min` : s.sec != null ? `${s.sec} s` : '';
        const reps = (s as { reps?: number }).reps;
        return [s.kind, reps ? `${reps}x` : '', len, s.hr ?? '', s.cue ?? ''].filter(Boolean).join(' ');
      })
    : null;
  return {
    day,
    date,
    type: w.type,
    distance: w.distance ?? null,
    duration: w.duration ?? null,
    target_hr: w.target_hr ?? null,
    target_pace: w.target_pace ?? null,
    elevation_gain_m: w.elevation_gain_m ?? null,
    description: w.description ?? null,
    notes: w.notes ?? null,
    steps,
    strength: w.strength
      ? { name: w.strength.name, minutes: w.strength.duration_minutes ?? null, exercises: w.strength.exercises?.map((e) => e.exercise) ?? [] }
      : null,
    indoor_alternative: w.indoor_alternative?.description ?? w.indoor_alternative?.type ?? null,
  };
}

/** A plan week in calendar order with each day's date, from the week's Sunday. */
export function planWeekView(week: PlanWeek, weekStart: string) {
  const workouts = (week.workouts ?? {}) as Record<string, Workout>;
  const lookup = (d: string) => workouts[d] ?? workouts[d.toLowerCase()];
  return {
    week_number: week.week_number,
    week_start: weekStart,
    week_end: addDays(weekStart, 6),
    phase: week.phase ?? null,
    focus: week.focus ?? null,
    planned_km: num(week.total_km),
    planned_elevation_gain_m: num(week.total_elevation_gain_m),
    days: DAYS.map((d, i) => summarizeWorkout(d, addDays(weekStart, i), lookup(d))),
  };
}

/** Whole weeks from `today` to `raceDate` (rounded down), or null. */
export function weeksUntil(today: string, raceDate: string | null | undefined): number | null {
  if (!raceDate) return null;
  const days = (Date.parse(`${raceDate.slice(0, 10)}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / DAY_MS;
  return Math.floor(days / 7);
}
