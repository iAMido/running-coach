export const runtime = 'nodejs';

import { NextRequest, NextResponse, after } from 'next/server';
import { callOpenRouter } from '@/lib/ai/openrouter';
import { COACH_STATIC_BLOCK, buildCoachDynamicBlock } from '@/lib/ai/coach-prompts';
import { buildContext, detectQueryType, getContextStats } from '@/lib/rag/context-builder';
import type { ChatMessage } from '@/lib/db/types';
import { getAuthenticatedUser } from '@/lib/auth/get-user';
import { askCoachRequestSchema, validateInput } from '@/lib/validation/schemas';
import { supabase } from '@/lib/db/supabase';
import { calculateCurrentWeek } from '@/lib/utils/week-calculator';
import { getActivePlan } from '@/lib/db/plans';
import {
  validateContext as supervisorValidate,
  serializeWarnings,
  logCoachCall,
  runCritic,
} from '@/lib/supervisor';
import { TOKEN_BUDGETS_PER_QUERY } from '@/lib/rag/types';
import { MODEL_FOR } from '@/lib/ai/model-registry';
import { getLatestRecoveryReading } from '@/lib/db/wellness';
import { coachSkipsToday, hasSessionToday, letCoachDecide } from '@/lib/coach/today-advice';
import { readSkip, SKIP_TODAY_RULES, stripSkip } from '@/lib/coach/chat-skip';
import { getGarminFeedStatus } from '@/lib/db/garmin-wellness';
import { garminFeedProblem } from '@/lib/garmin/feed';
import { mergeAdjustedWeek, weekChanged } from '@/lib/coach/plan-merge';
import { autoSyncPlanToWatch } from '@/lib/intervals/auto-sync';
import type { PlanWeek } from '@/lib/db/types';
import { turnTimestamps } from '@/lib/coach/chat-order';
import { withTurnContext } from '@/lib/coach/chat-turn';

/** The model answered in edit mode but no session changed: write nothing, show no banner. */
class NoPlanChange extends Error {}

// Detect if user wants to modify their training plan
function detectPlanModificationIntent(query: string): boolean {
  const modificationPatterns = [
    /\b(change|modify|adjust|update|swap|move|reduce|increase|skip|cancel|reschedule)\b.*\b(plan|workout|training|run|session|week)/i,
    /\b(plan|workout|training|run|session|week)\b.*\b(change|modify|adjust|update|swap|move|reduce|increase|skip|cancel)/i,
    /\bi('m| am)\s+(injured|sick|tired|busy|traveling)/i,
    /\bcan('t| not)\s+(run|train|make it)/i,
    /\b(too\s+(tired|busy|sore)|need\s+(rest|recovery|less))/i,
    /\b(move|switch|swap)\s+\w+('s)?\s+(run|workout|session)/i,
    /\b(this week|next week|tomorrow)\b.*\b(easier|harder|less|more|off|rest)/i,
    /\bmake\s+(it|my\s+(training|plan|week))\s+(easier|harder|lighter)/i,
    /\breduce\s+(volume|mileage|intensity|training)/i,
    /\badd\s+(more|extra|another)\s+(rest|recovery|easy)/i,
    // Hebrew: move / shift / change / skip / cancel / swap / postpone / lighten / reduce / add.
    // On 2026-11-12 "אתה יכול להעביר את האימון של אתמול, להיום?" never reached
    // edit mode — the patterns were English only — so the coach agreed to the
    // move and nothing moved.
    /(להעביר|תעביר|אעביר|להזיז|תזיז|אזיז|לשנות|תשנה|לדלג|אדלג|לבטל|תבטל|להחליף|תחליף|לדחות|תדחה|להקל|תקל|להוריד|תוריד|להוסיף|תוסיף)/,
  ];

  return modificationPatterns.some(pattern => pattern.test(query));
}

// Build a prompt that asks the AI to generate structured plan changes
function buildPlanModificationPrompt(
  basePrompt: string,
  currentPlan: unknown,
  currentWeek: number,
  userRequest: string
): string {
  return `${basePrompt}

## PLAN MODIFICATION MODE ACTIVATED

The user wants to modify their training plan. You MUST respond in TWO parts:

### PART 1: Conversational Response
Acknowledge their request and explain what changes you're making and why.

### PART 2: Structured Changes (REQUIRED)
After your conversational response, output the plan changes in this EXACT JSON format wrapped in <plan_changes> tags:

<plan_changes>
{
  "adjustment_summary": "Brief description of changes",
  "recommendations": ["Change 1", "Change 2"],
  "warnings": ["Any concerns - optional"],
  "adjusted_weeks": [
    {
      "week_number": ${currentWeek},
      "phase": "Current phase",
      "focus": "Week focus after adjustment",
      "total_km": 30,
      "workouts": {
        "Sunday": { "type": "...", "duration": "...", "distance": "...", "target_hr": "...", "target_pace": "...", "description": "..." },
        "Monday": { "type": "...", "duration": "...", "distance": "...", "target_hr": "...", "target_pace": "...", "description": "..." }
      }
    }
  ]
}
</plan_changes>

### CURRENT PLAN STATE
${JSON.stringify(currentPlan, null, 2)}

### CURRENT POSITION
Week ${currentWeek} of the plan

### USER'S REQUEST
"${userRequest}"

IMPORTANT:
- You MUST include the <plan_changes> JSON block after your conversational response
- If the athlete is NOT actually asking to change the plan (a question, an analysis, a correction of an earlier answer), output "adjusted_weeks": [] — never restate an unchanged week. Do not tell the athlete the plan was updated.
- Resolve "today", "yesterday", "tomorrow" from the "## Today" section of the athlete data, never from the most recent run.
- To MOVE a session, put the same session (same type, distance, duration, targets) on the new day and remove it from the old day. Copy every day you are not changing exactly as it is.
- Do not invent extra content (an added warm-up, extra drills) the plan did not have.
- Generate the FULL week's workouts (Sunday through Saturday) for every week you change
- If changes affect multiple weeks, include all affected weeks
- The week starts on SUNDAY
- Be specific about workout details (paces, HR zones, duration)
`;
}

/** A sessionId that is not one of the signed-in athlete's chats. */
class ChatSessionNotFound extends Error {}

export async function POST(request: NextRequest) {
  const auth = await getAuthenticatedUser();
  if (!auth.authenticated || !auth.userId) {
    return NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: 401 });
  }

  const userId = auth.userId;
  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    return NextResponse.json({ error: 'OpenRouter API key not configured' }, { status: 500 });
  }

  try {
    const body = await request.json();

    // Validate input
    const validation = validateInput(askCoachRequestSchema, body);
    if (!validation.success) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }

    const { messages, sessionId: incomingSessionId } = validation.data as {
      messages: ChatMessage[];
      sessionId?: string | null;
    };

    // Get the user's query from the last message
    const lastUserMessage = messages.filter(m => m.role === 'user').pop();
    const query = lastUserMessage?.content || '';
    // Book search for a SHORT follow-up ("2. Don't know", "1 2 days before")
    // also carries the coach's previous message — usually the question being
    // answered. Searched alone, those words matched no book, and the coach
    // answered follow-ups with no methodology at all (6 of 16 chats in one
    // week). The query type is still judged on the athlete's own words.
    const previousCoach = [...messages].reverse().find(m => m.role === 'assistant')?.content ?? '';
    const isShortFollowUp = query.trim().split(/\s+/).length < 12 && previousCoach.length > 0;
    const retrievalQuery = isShortFollowUp ? `${previousCoach.slice(-600)}\n\nAthlete: ${query}` : query;

    // Resolve or create a chat session. The page sends sessionId on
    // continuing conversations; on the very first turn we create one and
    // seed the title from the first user message. Session creation stays
    // synchronous because the response must carry sessionId; message
    // persistence is deferred to after() below — persisting the user
    // message only after the AI succeeds also kills the duplicate-turn bug
    // where a failed call + retry double-inserted the same user message.
    const queryType = detectQueryType(query);
    // A short follow-up ("yesterday (Wednesday) was a run I missed, I'll do it
    // today") answers the athlete's own previous request — judge both together.
    const previousUser = messages.filter(m => m.role === 'user').slice(-2, -1)[0]?.content ?? '';
    const isPlanModification =
      detectPlanModificationIntent(query) || (isShortFollowUp && detectPlanModificationIntent(previousUser));

    // One round of parallel fetches for everything independent: the chat
    // session (create if new), the active plan (used by plan-mod, preflight,
    // AND buildContext — previously fetched 3x per request), and the RAG
    // context itself.
    const [chatSessionId, storedPlan] = await Promise.all([
      (async (): Promise<string | null> => {
        if (incomingSessionId) {
          // The id comes from the browser: it must be one of this athlete's
          // sessions before anything is saved into it.
          const { data: owned } = await supabase
            .from('coach_chat_sessions')
            .select('id')
            .eq('id', incomingSessionId)
            .eq('user_id', userId)
            .maybeSingle();
          if (owned) return owned.id as string;
          throw new ChatSessionNotFound();
        }
        if (!query) return null;
        const { data: newSession } = await supabase
          .from('coach_chat_sessions')
          .insert({ user_id: userId, title: query.slice(0, 80) })
          .select('id')
          .single();
        return newSession?.id ?? null;
      })(),
      getActivePlan(userId),
    ]);

    // A clear need to rest is the coach's decision: made before the answer is
    // written, so the coach explains it instead of asking.
    const activePlan = await letCoachDecide(userId, storedPlan);
    if (activePlan !== storedPlan) after(() => autoSyncPlanToWatch(userId, 'coach_rest').then(() => undefined));
    const maySkip = !isPlanModification && hasSessionToday(activePlan);

    // The supervisor's two feed-freshness lookups need nothing from the context,
    // so they run while it builds instead of one after another afterwards.
    // Each settles to `undefined` on error ("not checked" — no warning, which
    // beats a false "stale" claim from a transient database error).
    const feedChecks = Promise.all([
      getLatestRecoveryReading(userId)
        .then((r): string | null => r?.row.day ?? null)
        .catch((): undefined => undefined),
      getGarminFeedStatus(userId)
        .then((status) => garminFeedProblem(status))
        .catch(() => undefined),
    ]);

    // Safety net for longer conversational replies ("Can you take me from
    // here?"): if the books matched nothing, search them once more with the
    // coach's previous message included. Only the book search is repeated.
    const context = await buildContext(userId, retrievalQuery, queryType, {
      plan: activePlan,
      bookFallbackQuery: !isShortFollowUp && previousCoach
        ? `${previousCoach.slice(-600)}\n\nAthlete: ${query}`
        : undefined,
    });

    let currentWeek = 1;
    if (isPlanModification && activePlan) {
      const startDate = activePlan.start_date
        || (activePlan.created_at ? activePlan.created_at.split('T')[0] : new Date().toISOString().split('T')[0]);
      currentWeek = calculateCurrentWeek(startDate, activePlan.duration_weeks).currentWeek;
    }

    // Dynamic system block: RAG context (+ plan-modification instructions
    // when needed). The static persona/instructions block travels separately
    // as cacheableSystemPrefix so Anthropic's prompt cache actually hits —
    // it's byte-identical across every call.
    let systemPrompt: string;
    if (isPlanModification && activePlan) {
      systemPrompt = buildPlanModificationPrompt(
        buildCoachDynamicBlock(context),
        { ...activePlan.plan_json, day_decisions: undefined }, // in the training state, in words
        currentWeek,
        query
      );
    } else {
      systemPrompt = buildCoachDynamicBlock(context) + (maySkip ? SKIP_TODAY_RULES : '');
    }

    // Pre-flight supervisor gate. Reads the assembled context, flags silent
    // gaps (no planned-today workout, no recent runs, etc.), and may inject
    // a short "SUPERVISOR NOTES" block at the end of the system prompt so
    // the model acknowledges gaps instead of confabulating around them.
    // Recovery-feed freshness. Best-effort: if this lookup fails we pass
    // `undefined`, which means "not checked" and raises no warning — better
    // than a false "stale" claim from a transient database error.
    //
    // Measured from the last READING, not the last row. A row exists for today
    // from just after local midnight — the nightly sync writes ctl/atl before
    // the watch has uploaded anything — so asking for the newest row reported
    // the recovery feed as perfectly current every morning while every
    // watch-sourced field in it was null.
    // Both lookups were started before the context build (see feedChecks).
    const [latestWellnessDay, garminProblem] = await feedChecks;

    const preflight = supervisorValidate({
      context,
      queryType,
      plan: activePlan,
      latestWellnessDay,
      garminFeedProblem: garminProblem,
    });
    if (preflight.augmentedSystemSuffix) {
      systemPrompt = systemPrompt + preflight.augmentedSystemSuffix;
    }

    // This turn's context rides in the athlete's latest message, not in the
    // system prompt, so the persona and the conversation so far are a stable
    // prefix the prompt cache can serve (see lib/coach/chat-turn.ts).
    const apiMessages: ChatMessage[] = withTurnContext(messages, systemPrompt);

    // Pick the model from the registry: plan modifications need structured
    // JSON output + accuracy, so they go through Sonnet; everything else
    // through the chat_default model.
    const chatModel = isPlanModification ? MODEL_FOR.plan_modification : MODEL_FOR.chat_default;
    const callStart = Date.now();
    const response = await callOpenRouter(apiMessages, {
      apiKey,
      model: chatModel,
      maxTokens: isPlanModification ? 4000 : 1500,
      cacheableSystemPrefix: COACH_STATIC_BLOCK,
      cacheConversation: true,
      spendUserId: userId,
    });
    const callLatencyMs = Date.now() - callStart;

    if (response.error) {
      return NextResponse.json({ error: response.error }, { status: response.budgetExceeded ? 429 : 500 });
    }

    // Get context stats for debugging/monitoring
    const stats = getContextStats(context);

    // If this was a plan modification request, try to parse and apply changes
    let planUpdated = false;
    let adjustmentSummary: string | undefined;

    if (isPlanModification && activePlan && response.content) {
      // Try to extract plan changes from the response
      const planChangesMatch = response.content.match(/<plan_changes>([\s\S]*?)<\/plan_changes>/);

      if (planChangesMatch) {
        try {
          const changesJson = planChangesMatch[1].trim();
          const adjustmentResult = JSON.parse(changesJson);

          if (adjustmentResult.adjusted_weeks && Array.isArray(adjustmentResult.adjusted_weeks)) {
            // Merge adjusted weeks into the existing plan. Only weeks whose
            // sessions actually changed are written, and each keeps what the
            // model left out (strength, watch steps, climb) — see plan-merge.ts.
            // A "no changes" restatement on 2026-11-10 wiped week 1's strength
            // and watch steps twice.
            const existingWeeks = activePlan.plan_json?.weeks || [];
            const updatedWeeks = [...existingWeeks];
            let changedWeeks = 0;

            for (const adjustedWeek of adjustmentResult.adjusted_weeks as PlanWeek[]) {
              const weekIndex = updatedWeeks.findIndex(
                (w: { week_number: number }) => w.week_number === adjustedWeek.week_number
              );
              const before = weekIndex !== -1 ? (updatedWeeks[weekIndex] as PlanWeek) : undefined;
              if (!adjustedWeek?.workouts || !weekChanged(before, adjustedWeek)) continue;
              const merged = mergeAdjustedWeek(before, adjustedWeek);
              changedWeeks++;
              if (weekIndex !== -1) {
                updatedWeeks[weekIndex] = merged;
              } else {
                updatedWeeks.push(merged);
              }
            }
            if (changedWeeks === 0) throw new NoPlanChange();

            // Sort weeks by week number
            updatedWeeks.sort((a: { week_number: number }, b: { week_number: number }) =>
              a.week_number - b.week_number
            );

            // Update the plan in database
            const updatedPlanJson = {
              ...activePlan.plan_json,
              weeks: updatedWeeks,
              last_adjusted: new Date().toISOString(),
              adjustment_history: [
                ...(activePlan.plan_json?.adjustment_history || []),
                {
                  date: new Date().toISOString(),
                  type: 'chat_request',
                  summary: adjustmentResult.adjustment_summary,
                  from_week: currentWeek,
                }
              ]
            };

            const { error: updateError } = await supabase
              .from('training_plans')
              .update({ plan_json: updatedPlanJson })
              .eq('id', activePlan.id);

            if (!updateError) {
              planUpdated = true;
              adjustmentSummary = adjustmentResult.adjustment_summary;
              // The watch shows this week and next: re-push the changed weeks.
              after(() => autoSyncPlanToWatch(userId, 'chat_edit').then(() => undefined));
            }
          }
        } catch (parseError) {
          if (!(parseError instanceof NoPlanChange)) console.error('Failed to parse plan changes:', parseError);
          // Continue without applying changes - the conversational response is still valuable
        }
      }
    }

    // The coach decided today's session is off. Said to him only if it was saved.
    const skip = maySkip ? readSkip(response.content) : null;
    if (skip) {
      const saved = await coachSkipsToday(userId, skip).catch((err) => { console.error('coach skip failed:', err); return null; });
      if (saved) {
        planUpdated = true;
        adjustmentSummary = `Skipped today: ${skip}`;
        after(() => autoSyncPlanToWatch(userId, 'coach_rest').then(() => undefined));
      }
    }

    // Never show the raw <plan_changes> block, whether or not anything was written.
    let displayContent = stripSkip(response.content.replace(/<plan_changes>[\s\S]*?<\/plan_changes>/, '')).trim();
    if (skip) {
      displayContent += planUpdated
        ? '\n\n**I took today\'s session off your plan.** You can change this on the home screen.'
        : '\n\nI could not update the plan just now. Rest today all the same.';
    } else if (planUpdated) {
      // Add confirmation to the response
      displayContent += `\n\n✅ **Your training plan has been updated!** The changes are now reflected in your Plan page.`;
    }

    // Everything below is bookkeeping the user shouldn't wait for:
    // telemetry row, Haiku critic, chat persistence. next/server after()
    // schedules it post-response with a platform guarantee it runs — the
    // previous fire-and-forget .catch() pattern survived on Vercel only
    // when the instance happened to stay warm. Persisting BOTH messages
    // here (after success) also fixes the duplicate-user-turn bug when a
    // failed AI call was retried.
    after(async () => {
      try {
        const callId = await logCoachCall({
          user_id: userId,
          route: '/api/coach/chat/ask',
          query_type: queryType,
          model: chatModel,
          context_tokens: stats.totalTokens,
          context_budget: TOKEN_BUDGETS_PER_QUERY[queryType],
          ceiling_hit: stats.totalTokens >= TOKEN_BUDGETS_PER_QUERY[queryType] * 0.95,
          cache_used: true,
          preflight_ok: preflight.ok,
          preflight_warnings: serializeWarnings(preflight.warnings),
          preflight_augmented: !!preflight.augmentedSystemSuffix,
          latency_ms: callLatencyMs,
          status: response.error ? 'error' : 'ok',
          error_message: response.error ?? null,
          plan_modified: planUpdated,
        });

        if (chatSessionId && lastUserMessage) {
          // Explicit timestamps: one insert gives both rows the same now(),
          // and a reloaded chat then showed replies above their questions.
          const { user: userAt, assistant: assistantAt } = turnTimestamps();
          await supabase.from('coach_chat_messages').insert([
            {
              session_id: chatSessionId,
              user_id: userId,
              role: 'user',
              content: lastUserMessage.content,
              created_at: userAt,
            },
            {
              session_id: chatSessionId,
              user_id: userId,
              role: 'assistant',
              created_at: assistantAt,
              content: displayContent,
              supervisor: {
                callId,
                preflightOk: preflight.ok,
                warnings: preflight.warnings,
              },
            },
          ]);
          const { count } = await supabase
            .from('coach_chat_messages')
            .select('id', { count: 'exact', head: true })
            .eq('session_id', chatSessionId);
          await supabase
            .from('coach_chat_sessions')
            .update({ message_count: count || 0, updated_at: new Date().toISOString() })
            .eq('id', chatSessionId)
            .eq('user_id', userId);
        }

        if (!response.error && callId) {
          await runCritic({
            userId,
            callId,
            route: '/api/coach/chat/ask',
            queryType,
            userQuery: query,
            coachResponse: displayContent,
            contextSummary: summarizeContext(context, isPlanModification, currentWeek),
            preflightWarnings: preflight.warnings,
          });
        }
      } catch (err) {
        console.warn('post-response bookkeeping failed:', err instanceof Error ? err.message : err);
      }
    });

    return NextResponse.json({
      content: displayContent,
      sources: {
        books: context.bookContext.sources,
        coachWorkouts: context.coachContext.workoutsIncluded,
      },
      metadata: {
        queryType,
        fatigueScore: context.userContext.metadata.fatigueScore,
        currentPhase: context.userContext.metadata.currentPhase,
        contextStats: stats,
        planModification: isPlanModification,
        planUpdated,
        adjustmentSummary,
      },
      supervisor: {
        callId: null,
        preflightOk: preflight.ok,
        warnings: preflight.warnings,
      },
      sessionId: chatSessionId,
    });
  } catch (error) {
    if (error instanceof ChatSessionNotFound) {
      return NextResponse.json({ error: 'Chat session not found' }, { status: 404 });
    }
    console.error('Error in chat:', error);
    return NextResponse.json({ error: 'Failed to get response' }, { status: 500 });
  }
}

function summarizeContext(
  context: import('@/lib/rag/types').EnhancedContext,
  isPlanModification: boolean,
  currentWeek: number,
): string {
  const u = context.userContext.metadata;
  const lines = [
    `current_phase=${u.currentPhase || 'none'} fatigue=${u.fatigueScore === null ? 'n/a' : u.fatigueScore.toFixed(1) + '/10'} runs_in_context=${u.runsIncluded} has_plan=${u.hasActivePlan}`,
    `book_sources=${context.bookContext.sources.length} coach_workouts=${context.coachContext.workoutsIncluded.length}`,
    `query_week=${currentWeek} plan_modification=${isPlanModification}`,
  ];
  return lines.join('\n');
}
