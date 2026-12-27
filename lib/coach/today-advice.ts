/** Today's conflict between the recovery check and the plan: read it, answer it, take the answer back. */
import { supabase } from '@/lib/db/supabase';
import { getActivePlan } from '@/lib/db/plans';
import { getAthleteProfile } from '@/lib/db/profile';
import { readinessForUser } from '@/lib/coach/readiness-service';
import { getRunsLite } from '@/lib/coach/visual-data';
import { applyChoice, decisionFor, findConflict, skipFor, undoChoice, withoutUndo, type DayChoice, type TodayAdvice } from '@/lib/coach/day-decision';
import { parseZonesFromProfile } from '@/lib/utils/zones';
import { userDateStr } from '@/lib/utils/user-time';
import { addDays, isSession, planDays } from '@/lib/coach/visual-model';
import { planStartDate } from '@/lib/utils/plan-start';
import type { PlanData, TrainingPlan } from '@/lib/db/types';

/** Refused for a reason the athlete can read. */
export class AdviceChanged extends Error {}

const sessionOn = (plan: TrainingPlan, day: string) => isSession(planDays(planStartDate(plan).slice(0, 10), plan.plan_json?.weeks).get(day)?.workout);
const ranOn = async (userId: string, day: string) => (await getRunsLite(userId, day)).some((r) => r.day < addDays(day, 1));

async function conflictNow(userId: string, plan: TrainingPlan | null, today: string) {
  // Cheap checks first: most days there is nothing to ask the database.
  if (!plan || decisionFor(plan, today) || !sessionOn(plan, today)) return null;
  const [{ readiness, recovery }, ran] = await Promise.all([readinessForUser(userId, plan), ranOn(userId, today)]);
  return findConflict(plan, readiness, recovery, today, ran);
}

export async function getTodayAdvice(userId: string): Promise<TodayAdvice> {
  const plan = await getActivePlan(userId), today = userDateStr(), made = decisionFor(plan, today);
  return { conflict: await conflictNow(userId, plan, today), decision: made && withoutUndo(made) };
}

async function savePlan(plan: TrainingPlan, userId: string, planJson: PlanData) {
  const { error } = await supabase.from('training_plans').update({ plan_json: planJson }).eq('id', plan.id).eq('user_id', userId).eq('status', 'active');
  if (error) throw new Error(`Could not save the choice: ${error.message}`);
}

/** `day` is the date the athlete was looking at: a pop-up left open past midnight must not change the next day. */
export async function answerToday(userId: string, day: string, choice: DayChoice | 'undo' | 'coach'): Promise<TodayAdvice> {
  const today = userDateStr();
  if (day !== today) throw new AdviceChanged('This was for another day. Reload to see today.');
  const plan = await getActivePlan(userId);
  if (!plan) throw new AdviceChanged('There is no active plan.');

  if (choice === 'undo') {
    const back = undoChoice(plan, today);
    if (!back) throw new AdviceChanged('The plan has changed since, so this cannot be undone here. Ask the coach to change it.');
    await savePlan(plan, userId, back);
    return { conflict: await conflictNow(userId, { ...plan, plan_json: back }, today), decision: null };
  }
  // Worked out again here: the browser only says which option was tapped.
  const conflict = await conflictNow(userId, plan, today);
  const by = choice === 'coach' ? 'coach' : 'athlete', wanted = choice === 'coach' ? 'rest' : choice;
  if (!conflict || (by === 'coach' && !conflict.mustRest) || !conflict.options.some((o) => o.choice === wanted)) throw new AdviceChanged('Today has changed since you opened this. Reload to see it.');
  const { planJson, decision } = applyChoice(plan, conflict, wanted, parseZonesFromProfile(await getAthleteProfile(userId)), new Date(), by);
  await savePlan(plan, userId, planJson);
  return { conflict: null, decision: withoutUndo(decision) };
}

async function coachRests(userId: string, plan: TrainingPlan, conflict: NonNullable<TodayAdvice['conflict']>): Promise<TrainingPlan> {
  const { planJson } = applyChoice(plan, conflict, 'rest', parseZonesFromProfile(await getAthleteProfile(userId)), new Date(), 'coach');
  await savePlan(plan, userId, planJson);
  return { ...plan, plan_json: planJson };
}

/** Before a chat answer: if today's session clearly must be skipped, skip it, so the coach talks about a decision already made. Best-effort. */
export async function letCoachDecide(userId: string, plan: TrainingPlan | null): Promise<TrainingPlan | null> {
  try {
    const conflict = await conflictNow(userId, plan, userDateStr());
    return plan && conflict?.mustRest ? await coachRests(userId, plan, conflict) : plan;
  } catch (err) {
    console.error('coach decision unavailable:', err);
    return plan;
  }
}

/** The chat coach decided today's session is off (illness, injury). Null when there is nothing left to skip. */
export async function coachSkipsToday(userId: string, reason: string): Promise<TrainingPlan | null> {
  const today = userDateStr();
  // Read again: the answer took seconds to write, and the plan may have changed.
  const plan = await getActivePlan(userId), skip = plan && skipFor(plan, today, reason);
  if (!plan || !skip || await ranOn(userId, today)) return null;
  return coachRests(userId, plan, skip);
}

export const hasSessionToday = (plan: TrainingPlan | null) => !!plan && sessionOn(plan, userDateStr());
