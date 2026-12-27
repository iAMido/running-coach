/** GET today's conflict between the recovery check and the plan. POST { day, choice } answers it, or takes the answer back. */
export const runtime = 'nodejs';

import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import { getAuthenticatedUser } from '@/lib/auth/get-user';
import { autoSyncPlanToWatch } from '@/lib/intervals/auto-sync';
import { DAY_CHOICES } from '@/lib/coach/day-decision';
import { AdviceChanged, answerToday, getTodayAdvice } from '@/lib/coach/today-advice';
import { validateInput } from '@/lib/validation/schemas';

const answerSchema = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), choice: z.enum([...DAY_CHOICES, 'undo', 'coach']) });

export async function GET() {
  const auth = await getAuthenticatedUser();
  if (!auth.userId) return NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: 401 });
  try {
    return NextResponse.json(await getTodayAdvice(auth.userId));
  } catch (err) {
    console.error('today advice failed:', err);
    return NextResponse.json({ error: 'Could not check today' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const auth = await getAuthenticatedUser();
  if (!auth.userId) return NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: 401 });
  const input = validateInput(answerSchema, await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: input.error }, { status: 400 });
  try {
    const { day, choice } = input.data, userId = auth.userId;
    const advice = await answerToday(userId, day, choice);
    // Same as every other plan change: the watch follows, if auto-sync is on.
    if (choice !== 'keep') after(() => autoSyncPlanToWatch(userId, 'day_decision').then(() => undefined));
    return NextResponse.json(advice);
  } catch (err) {
    if (err instanceof AdviceChanged) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error('today answer failed:', err);
    return NextResponse.json({ error: 'Your choice was not saved. Try again.' }, { status: 500 });
  }
}
