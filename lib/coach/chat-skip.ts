/**
 * The chat coach's authority to call off today's session (2026-12-27). Pure.
 * The watch cannot see a fever or a sharp pain; the athlete tells the coach.
 * One small tag, not the plan-edit mode: it can only skip today, nothing else.
 */
export const SKIP_TODAY_RULES = `

## YOU MAY CALL OFF TODAY'S SESSION
If the athlete's own message in this conversation reports something that makes today's session a clear no, YOU decide: tell him plainly that today is off and why, then end your answer with exactly
<skip_today>the reason, one short sentence</skip_today>
The app then takes the session off the plan.
- A clear no: fever or illness, an injury, sharp or worsening pain, pain that changes how he runs, chest pain, faintness or unusual breathlessness (for these last three also tell him to get medical help).
- NOT a clear no: tiredness, ordinary muscle soreness, a bad night, low mood, no time, bad weather, a question about whether to run. Then advise, and leave the choice to him. Do not use the tag.
- Something he says is over, or happened on another day, is not a reason for today.
- Never say the session was removed without the tag.`;

/** The reason the coach gave, or null when nothing was called off. */
export function readSkip(answer: string): string | null {
  const reason = /<skip_today>([\s\S]*?)<\/skip_today>/i.exec(answer)?.[1].replace(/\s+/g, ' ').trim();
  return reason ? reason.slice(0, 240) : null;
}

/** The answer without the tag, including one that was cut off before it closed. */
export const stripSkip = (answer: string) => answer.replace(/<skip_today>[\s\S]*?(<\/skip_today>|$)/i, '');
