/**
 * The connector's tools. All read-only, all scoped to the token's user:
 * `ctx.userId` comes from a verified access token, never from arguments.
 *
 * They reuse the app's own readers (season status, training state, readiness)
 * so Claude sees the same numbers as the dashboard and the coach.
 */

import { supabase } from '@/lib/db/supabase';
import { getActivePlan } from '@/lib/db/plans';
import { getAthleteProfile } from '@/lib/db/profile';
import { getRecentWellness } from '@/lib/db/wellness';
import { listEvents } from '@/lib/db/season-events';
import { seasonStatus } from '@/lib/coach/season-status';
import { buildTrainingState, formatTrainingState } from '@/lib/coach/training-state';
import { readinessForUser } from '@/lib/coach/readiness-service';
import type { Lap, PlanWeek, Run, TrainingPlan } from '@/lib/db/types';
import { planStartDate } from '@/lib/utils/plan-start';
import { userDateStr, userDateStrDaysAgo } from '@/lib/utils/user-time';
import { intArg, stringArg, ToolInputError, type Tool, type ToolDefinition } from './protocol';
import {
  addDays, planWeekView, summarizeLap, summarizeRun, sundayOf, weeklyVolume, weeksUntil,
} from './summaries';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false, idempotentHint: true, destructiveHint: false } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function def(name: string, title: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []): ToolDefinition {
  return {
    name, title, description,
    inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false },
    annotations: { ...READ_ONLY, title },
  };
}

/** Plan week number for `today` and the Sunday each week starts on. */
export function planCalendar(plan: Pick<TrainingPlan, 'start_date' | 'created_at' | 'duration_weeks'>, today: string) {
  const week1 = sundayOf(planStartDate(plan, today));
  const current = Math.floor((Date.parse(`${sundayOf(today)}T12:00:00Z`) - Date.parse(`${week1}T12:00:00Z`)) / (7 * 86_400_000)) + 1;
  return {
    week1,
    currentWeek: current,
    weekStart: (n: number) => addDays(week1, 7 * (n - 1)),
    planEnd: addDays(week1, 7 * plan.duration_weeks - 1),
  };
}

function findWeek(plan: TrainingPlan, n: number): PlanWeek | null {
  const weeks = plan.plan_json?.weeks;
  if (!Array.isArray(weeks)) return null;
  return weeks.find((w) => w.week_number === n) ?? weeks[n - 1] ?? null;
}

async function runsSince(userId: string, sinceDate: string, columns = '*', limit = 1000): Promise<Run[]> {
  const { data, error } = await supabase
    .from('runs')
    .select(columns)
    .eq('user_id', userId)
    // Israel midnight is 21:00/22:00 UTC the day before; a day early is
    // harmless here because callers bucket by local date.
    .gte('date', `${addDays(sinceDate, -1)}T00:00:00Z`)
    .order('date', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return (data ?? []) as unknown as Run[];
}

// ─────────────────────────────────────────────────────────────────────────

const getTrainingStatus: Tool = {
  definition: def(
    'get_training_status',
    'Training status',
    'Start here. Today in Israel; the season (goal race, date, weeks to go, current phase and its KPI targets with status); ' +
      "the active plan's current week (planned vs done so far); today's readiness verdict (GO / EASY / REST) with reasons; " +
      "the last run; and the app's training-state summary (volume and climb trends, adherence, fitness/fatigue, decoupling).",
  ),
  async handler(_args, { userId }) {
    const today = userDateStr();
    const [plan, profile] = await Promise.all([getActivePlan(userId), getAthleteProfile(userId)]);
    const [season, state, readiness, lastRun] = await Promise.all([
      seasonStatus(userId).catch(() => null),
      buildTrainingState(userId, { plan, profile }).catch(() => null),
      readinessForUser(userId, plan).catch(() => null),
      runsSince(userId, '2000-01-01', '*', 1).then((r) => r[0] ?? null),
    ]);

    let planBlock: Record<string, unknown> | null = null;
    if (plan) {
      const cal = planCalendar(plan, today);
      const n = Math.min(Math.max(cal.currentWeek, 1), plan.duration_weeks);
      const week = findWeek(plan, n);
      const done = await runsSince(userId, cal.weekStart(n), 'date,distance_km,duration_min,elevation_gain_m');
      // Only read when today is inside week n (this_week is null otherwise).
      const thisWeek = weeklyVolume(done, 1, today)[0];
      planBlock = {
        name: plan.plan_json?.plan_name ?? plan.plan_type,
        goal: plan.plan_json?.goal ?? null,
        start: cal.week1,
        end: cal.planEnd,
        total_weeks: plan.duration_weeks,
        current_week: cal.currentWeek,
        status: cal.currentWeek < 1 ? 'not started' : cal.currentWeek > plan.duration_weeks ? 'finished' : 'in progress',
        this_week: week && cal.currentWeek >= 1 && cal.currentWeek <= plan.duration_weeks
          ? {
              phase: week.phase ?? null,
              focus: week.focus ?? null,
              planned_km: week.total_km ?? null,
              planned_elevation_gain_m: week.total_elevation_gain_m ?? null,
              done_km: thisWeek.distance_km,
              done_runs: thisWeek.runs,
              done_elevation_gain_m: thisWeek.elevation_gain_m,
            }
          : null,
      };
    }

    const macro = season?.macro;
    return {
      today,
      season: macro
        ? {
            goal: macro.goal_name,
            race_date: macro.race_date,
            race_distance_km: macro.race_distance_km,
            race_elevation_gain_m: macro.race_elevation_gain_m,
            weeks_to_race: weeksUntil(today, macro.race_date),
            current_phase: season.current
              ? {
                  number: season.current.entry.phase.phase_number,
                  name: season.current.entry.phase.name,
                  goal: season.current.entry.phase.goal ?? season.current.entry.phase.focus,
                  week_of_phase: season.current.weekOfPhase,
                  weeks_left: season.current.weeksLeft,
                  start: season.current.entry.start,
                  end: season.current.entry.end,
                }
              : null,
            kpis: season.statuses.map((s) => ({
              target: s.kpi.label,
              current: s.current,
              met: s.current === null ? null : s.met,
              trend: s.trend,
              detail: s.detail,
            })),
            recommendation: season.recommendation?.message ?? null,
            weeks_of_slack_before_race: season.raceSlackWeeks,
          }
        : null,
      plan: planBlock,
      readiness: readiness
        ? { verdict: readiness.readiness.verdict, reasons: readiness.readiness.reasons, recovery_data_age_days: readiness.recoveryAgeDays }
        : null,
      last_run: lastRun ? summarizeRun(lastRun) : null,
      training_state: state ? formatTrainingState(state) : null,
      athlete: profile
        ? {
            max_hr: profile.max_hr ?? null,
            resting_hr: profile.resting_hr ?? null,
            lactate_threshold_hr: profile.lactate_threshold_hr ?? null,
            hr_zones: {
              z1: profile.hr_zone_z1 ?? null, z2: profile.hr_zone_z2 ?? null, z3: profile.hr_zone_z3 ?? null,
              z4: profile.hr_zone_z4 ?? null, z5: profile.hr_zone_z5 ?? null, z6: profile.hr_zone_z6 ?? null,
            },
            training_days: profile.training_days ?? null,
            long_term_goal: profile.long_term_goal ?? null,
          }
        : null,
    };
  },
};

const listRuns: Tool = {
  definition: def(
    'list_runs',
    'List runs',
    'Runs, newest first: date and start time (Israel), name, type, distance, duration, pace and grade-adjusted pace, ' +
      'HR, climb and descent, cadence, decoupling, TRIMP load, time in each HR zone. Use get_run for laps and the post-run feedback.',
    {
      days: { type: 'integer', minimum: 1, maximum: 730, default: 14, description: 'How many days back to look.' },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      type: { type: 'string', description: 'Only runs whose type contains this text, e.g. "Long", "Easy", "Intervals", "Trail".' },
    },
  ),
  async handler(args, { userId }) {
    const days = intArg(args, 'days', 14, 1, 730);
    const limit = intArg(args, 'limit', 50, 1, 200);
    const type = stringArg(args, 'type', { max: 40 })?.toLowerCase() ?? null;
    const rows = await runsSince(userId, userDateStrDaysAgo(days), '*', type ? 1000 : limit + 5);
    const since = userDateStrDaysAgo(days);
    const runs = rows
      .map(summarizeRun)
      .filter((r) => r.date >= since)
      .filter((r) => !type || (r.type ?? '').toLowerCase().includes(type) || (r.name ?? '').toLowerCase().includes(type))
      .slice(0, limit);
    return { since, count: runs.length, runs };
  },
};

const getRun: Tool = {
  definition: def(
    'get_run',
    'Run detail',
    'One run with its laps and the post-run feedback (rating, effort, feeling, comment, whether the plan was followed). ' +
      'Takes a run id from list_runs.',
    { run_id: { type: 'string', description: 'The id from list_runs.' } },
    ['run_id'],
  ),
  async handler(args, { userId }) {
    const id = stringArg(args, 'run_id', { required: true, pattern: UUID })!;
    const { data: run, error } = await supabase.from('runs').select('*').eq('id', id).eq('user_id', userId).maybeSingle();
    if (error) throw error;
    if (!run) throw new ToolInputError('No run with that id.');
    const [lapsRes, fbRes] = await Promise.all([
      supabase.from('laps').select('*').eq('run_id', id).order('lap_number'),
      supabase.from('run_feedback').select('rating,effort_level,feeling,pre_run_feeling,followed_plan,comment').eq('run_id', id).eq('user_id', userId),
    ]);
    if (lapsRes.error) throw lapsRes.error;
    if (fbRes.error) throw fbRes.error;
    return {
      run: { ...summarizeRun(run as Run), coach_notes: (run as Run).coach_notes ?? null },
      laps: ((lapsRes.data ?? []) as Lap[]).map(summarizeLap),
      feedback: fbRes.data?.[0] ?? null,
    };
  },
};

const getWeeklyVolume: Tool = {
  definition: def(
    'get_weekly_volume',
    'Weekly volume',
    'Totals per Sunday-Saturday week, newest first: runs, km, hours, climb, longest run. ' +
      'The first week is the one in progress (complete: false). Weeks with no runs are included as 0.',
    { weeks: { type: 'integer', minimum: 1, maximum: 104, default: 12 } },
  ),
  async handler(args, { userId }) {
    const weeks = intArg(args, 'weeks', 12, 1, 104);
    const today = userDateStr();
    const from = addDays(sundayOf(today), -7 * (weeks - 1));
    const runs = await runsSince(userId, from, 'date,distance_km,duration_min,elevation_gain_m', 5000);
    return { weeks: weeklyVolume(runs, weeks, today) };
  },
};

const getPlanWeek: Tool = {
  definition: def(
    'get_plan_week',
    'Plan week',
    "A week of the active training plan, day by day with dates: session type, distance or duration, target HR and pace, " +
      'climb, the watch steps, attached strength session and indoor alternative. Defaults to the current week; ' +
      'pass offset (-1 last week, 1 next week) or an absolute week number.',
    {
      offset: { type: 'integer', minimum: -52, maximum: 52, description: 'Weeks from the current one. Ignored when week is given.' },
      week: { type: 'integer', minimum: 1, maximum: 104, description: 'Plan week number.' },
    },
  ),
  async handler(args, { userId }) {
    const plan = await getActivePlan(userId);
    if (!plan) return { has_plan: false };
    const today = userDateStr();
    const cal = planCalendar(plan, today);
    const n = args.week != null ? intArg(args, 'week', 1, 1, 104) : cal.currentWeek + intArg(args, 'offset', 0, -52, 52);
    if (n < 1 || n > plan.duration_weeks) {
      throw new ToolInputError(`The plan has weeks 1 to ${plan.duration_weeks}; today is in week ${cal.currentWeek}.`);
    }
    const week = findWeek(plan, n);
    if (!week) throw new ToolInputError(`Week ${n} is missing from the plan.`);
    return {
      has_plan: true,
      plan_name: plan.plan_json?.plan_name ?? plan.plan_type,
      total_weeks: plan.duration_weeks,
      current_week: cal.currentWeek,
      ...planWeekView(week, cal.weekStart(n)),
    };
  },
};

const getSeasonPlan: Tool = {
  definition: def(
    'get_season_plan',
    'Season plan',
    'The whole season toward the goal race: every phase with dates, weekly km and climb ranges, goal, must-haves, ' +
      "things to avoid and watch for, KPI targets; the current phase's KPI status and the app's recommendation; " +
      'and training races (planned, suggested slots, and results).',
  ),
  async handler(_args, { userId }) {
    const season = await seasonStatus(userId);
    if (!season) return { has_season: false };
    const { macro } = season;
    const events = await listEvents(userId).catch(() => []);
    return {
      has_season: true,
      goal: macro.goal_name,
      race_date: macro.race_date,
      race_distance_km: macro.race_distance_km,
      race_elevation_gain_m: macro.race_elevation_gain_m,
      terrain_access: macro.terrain_access,
      start: macro.start_date,
      rationale: macro.rationale,
      intake: macro.intake,
      current_phase_number: season.current?.entry.phase.phase_number ?? null,
      recommendation: season.recommendation?.message ?? null,
      current_kpis: season.statuses.map((s) => ({ target: s.kpi.label, current: s.current, met: s.current === null ? null : s.met, trend: s.trend, detail: s.detail })),
      phases: season.timeline.map((t) => ({
        number: t.phase.phase_number,
        name: t.phase.name,
        start: t.start,
        end: t.end,
        weeks: t.weeks,
        dates_projected: t.projected,
        status: t.progress.status,
        weekly_km_range: t.phase.weekly_km_range,
        weekly_vert_range_m: t.phase.weekly_vert_range_m,
        goal: t.phase.goal ?? t.phase.focus,
        capability: t.phase.capability,
        key_sessions: t.phase.key_sessions,
        must_haves: t.phase.must_haves ?? [],
        avoid: t.phase.avoid ?? [],
        watch_for: t.phase.watch_for ?? [],
        exit_criteria: t.phase.exit_criteria,
        kpis: (t.phase.kpis ?? []).map((k) => k.label),
      })),
      races: events.map((e) => ({
        name: e.name, date: e.event_date, window: e.window_start ? [e.window_start, e.window_end] : null,
        priority: e.priority, status: e.status, distance_km: e.distance_km, elevation_gain_m: e.elevation_gain_m,
        purpose: e.purpose, linked_run_id: e.run_id,
      })),
    };
  },
};

const getRecovery: Tool = {
  definition: def(
    'get_recovery',
    'Recovery',
    "Daily recovery signals, newest first: resting HR, HRV, sleep hours and score, fitness (CTL), fatigue (ATL), form, VO2max, weight; " +
      "plus today's readiness verdict. Gaps mean the watch did not report that day.",
    { days: { type: 'integer', minimum: 1, maximum: 60, default: 7 } },
  ),
  async handler(args, { userId }) {
    const days = intArg(args, 'days', 7, 1, 60);
    const [rows, plan] = await Promise.all([getRecentWellness(userId, days), getActivePlan(userId)]);
    const readiness = await readinessForUser(userId, plan).catch(() => null);
    const n = (v: unknown) => (v == null ? null : Math.round(Number(v) * 10) / 10);
    return {
      readiness: readiness ? { verdict: readiness.readiness.verdict, reasons: readiness.readiness.reasons } : null,
      days: [...rows]
        .sort((a, b) => (a.day < b.day ? 1 : -1))
        .map((w) => ({
          day: w.day,
          resting_hr: n(w.resting_hr),
          hrv: n(w.hrv),
          sleep_hours: w.sleep_secs == null ? null : n(w.sleep_secs / 3600),
          sleep_score: n(w.sleep_score),
          fitness_ctl: n(w.ctl),
          fatigue_atl: n(w.atl),
          form: w.ctl == null || w.atl == null ? null : n(Number(w.ctl) - Number(w.atl)),
          vo2max: n(w.vo2max),
          weight_kg: n(w.weight_kg),
        })),
    };
  },
};

const getCoachReports: Tool = {
  definition: def(
    'get_coach_reports',
    'Coach reports',
    "The app coach's saved analyses (weekly reviews and other reports), newest first, with the full text.",
    { limit: { type: 'integer', minimum: 1, maximum: 10, default: 2 } },
  ),
  async handler(args, { userId }) {
    const limit = intArg(args, 'limit', 2, 1, 10);
    const { data, error } = await supabase
      .from('coach_reports')
      .select('report_type,title,week_start,week_end,content,created_at')
      .eq('user_id', userId)
      // The Sunday system-health audit lands here too; it is about the app, not the training.
      .neq('report_type', 'system_health')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw error;
    return {
      reports: (data ?? []).map((r) => ({
        type: r.report_type, title: r.title, week_start: r.week_start, week_end: r.week_end,
        created: userDateStr(new Date(r.created_at)),
        // A long review is still a few thousand words; cap so one call cannot flood the context.
        content: typeof r.content === 'string' && r.content.length > 12_000 ? `${r.content.slice(0, 12_000)}\n…(cut)` : r.content,
      })),
    };
  },
};

export const MCP_TOOLS: Tool[] = [
  getTrainingStatus, listRuns, getRun, getWeeklyVolume, getPlanWeek, getSeasonPlan, getRecovery, getCoachReports,
];
