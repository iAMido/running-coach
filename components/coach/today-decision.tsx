'use client';

/** The recovery check against today's session: explain it, let the athlete choose, show what was chosen. */
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ChevronRight, CircleSlash, Footprints, CalendarArrowDown, Feather } from 'lucide-react';
import type { DayChoice, DayConflict, TodayAdvice } from '@/lib/coach/day-decision';
import { fmtDay, fmtDayLong } from '@/lib/coach/visual-model';
import { BottomSheet } from '@/components/coach/ui';

const soft = { color: 'var(--rc-ink-3)' };
const ICON = { rest: CircleSlash, easy: Feather, move: CalendarArrowDown, keep: Footprints } as const;

/** The two main answers, on the blue area itself. The pop-up holds the others. */
export function QuickAnswers({ conflict, onChanged, onMore }: { conflict: DayConflict; onChanged: () => Promise<unknown> | void; onMore: () => void }) {
  const [busy, setBusy] = useState<DayChoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const choose = async (choice: DayChoice) => {
    setBusy(choice);
    const problem = await answer(conflict.day, choice);
    setError(problem);
    if (!problem) await onChanged();
    setBusy(null);
  };
  const button = 'min-h-12 px-5 rounded-full text-[16px] font-semibold disabled:opacity-60';
  const best = conflict.options.find((o) => o.recommended)!;
  return (
    <div>
      <p className="text-[16px] font-semibold mb-2.5">What do you want to do?</p>
      <div className="flex flex-wrap gap-2.5">
        <button type="button" disabled={!!busy} onClick={() => choose(best.choice)} className={button} style={{ background: '#fff', color: 'var(--rc-ink)' }}>{busy === best.choice ? 'Saving' : best.choice === 'rest' ? 'Rest, skip it' : best.title}</button>
        <button type="button" disabled={!!busy} onClick={() => choose('keep')} className={button} style={{ border: '1px solid rgba(255,255,255,0.4)' }}>{busy === 'keep' ? 'Saving' : 'Run as planned'}</button>
      </div>
      <div className="flex gap-6 mt-1.5 text-[15px] font-medium underline underline-offset-4">
        <button type="button" onClick={onMore} className="min-h-12 underline">More options</button>
        <Link href="/coach/ask" className="inline-flex items-center min-h-12">Ask coach</Link>
      </div>
      <p role="alert" className="mt-2 text-[15px] font-medium empty:hidden">{error}</p>
    </div>
  );
}

/** Sends a choice (or takes it back). Returns the error to show, or null when it was saved. */
async function answer(day: string, choice: DayChoice | 'undo' | 'coach'): Promise<string | null> {
  try {
    const res = await fetch('/api/coach/today', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ day, choice }) });
    if (res.ok) return null;
    return (await res.json().catch(() => null))?.error ?? 'Your choice was not saved. Try again.';
  } catch { return 'No connection. Your choice was not saved.'; }
}

export function TodayDecisionSheet({ conflict, open, onClose, onChanged }: { conflict: DayConflict | null; open: boolean; onClose: () => void; onChanged: () => Promise<unknown> | void }) {
  const [busy, setBusy] = useState<DayChoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const choose = async (choice: DayChoice) => {
    if (!conflict || busy) return;
    setBusy(choice);
    setError(null);
    const problem = await answer(conflict.day, choice);
    if (problem) setError(problem);
    else { await onChanged(); onClose(); }
    setBusy(null);
  };
  const c = conflict;
  const readings = c && [
    c.hrv != null && `HRV ${Math.round(c.hrv)}${c.hrvUsual != null ? `, usually ${Math.round(c.hrvUsual)}` : ''}`,
    c.sleepHours != null && `Sleep ${c.sleepHours} h`,
  ].filter(Boolean);
  return (
    <BottomSheet open={open && !!c} onClose={onClose} title={c?.verdict === 'REST' ? 'Your body asks for rest' : 'Your body asks for an easy day'} sub={c && fmtDayLong(c.day)}>
      {c && (
        <>
          <p className="text-[16px] leading-relaxed">The plan today is <strong className="font-semibold">{c.planned}</strong>. It is recommended that you <strong className="font-semibold">{c.verdict === 'REST' ? 'rest and skip it' : 'run easy instead'}</strong>, because:</p>
          <ul className="mt-3 p-4 rounded-[14px] space-y-2 text-[15px] leading-relaxed" style={{ background: 'var(--rc-surface-2)' }}>
            {c.reasons.map((r) => <li key={r}>{r}</li>)}
            {readings!.length > 0 && <li className="rc-mono text-[14px]" style={soft}>{readings!.join('. ')}</li>}
          </ul>
          <h3 className="mt-5 mb-2 text-[16px] font-semibold">What do you want to do?</h3>
          <div className="space-y-2.5">
            {c.options.map((o) => {
              const Icon = ICON[o.choice];
              return (
                <button key={o.choice} type="button" onClick={() => choose(o.choice)} disabled={!!busy} aria-busy={busy === o.choice}
                  className="rc-press w-full flex items-center gap-3.5 text-left rounded-[16px] p-4 disabled:opacity-60"
                  style={o.recommended ? { background: 'var(--rc-blue)', color: '#fff' } : { boxShadow: 'inset 0 0 0 1px var(--rc-line-2)' }}>
                  <Icon className="w-5 h-5 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-x-2 text-[17px] font-semibold">{busy === o.choice ? 'Saving' : o.title}{o.recommended && <span className="text-[13px] font-medium">Suggested</span>}</span>
                    <span className="block text-[14px] mt-0.5" style={o.recommended ? undefined : soft}>{o.detail}</span>
                  </span>
                  <ChevronRight className="w-4 h-4 shrink-0" aria-hidden />
                </button>
              );
            })}
          </div>
          <p role="alert" className="mt-3 text-[15px] font-medium empty:hidden" style={{ color: 'var(--rc-bad)' }}>{error}</p>
          <p className="mt-4 text-[14px]" style={soft}>Your plan updates and your coach sees what you chose. You can change it later today.</p>
          <Link href="/coach/ask" className="inline-flex items-center min-h-11 text-[15px] font-medium" style={{ color: 'var(--rc-blue)' }}>Talk it over with the coach</Link>
        </>
      )}
    </BottomSheet>
  );
}

type Decision = NonNullable<TodayAdvice['decision']>;

/** The need was clear, so the coach decided. He is told what and why, and can still say no. */
export function CoachDecisionSheet({ decision, open, onClose, onChanged }: { decision: Decision | null; open: boolean; onClose: () => void; onChanged: () => Promise<unknown> | void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const d = decision?.by === 'coach' ? decision : null;
  const runAnyway = async () => {
    if (!d) return;
    setBusy(true);
    const problem = await answer(d.day, 'undo') ?? await answer(d.day, 'keep');
    setError(problem);
    await onChanged();
    if (!problem) onClose();
    setBusy(false);
  };
  return (
    <BottomSheet open={open && !!d} onClose={onClose} title="No run today" sub={d && fmtDayLong(d.day)}>
      {d && (
        <>
          <p className="text-[16px] leading-relaxed">Your coach took <strong className="font-semibold">{d.planned}</strong> off your plan. This one is not a maybe:</p>
          <ul className="mt-3 p-4 rounded-[14px] space-y-2 text-[15px] leading-relaxed" style={{ background: 'var(--rc-surface-2)' }}>
            {d.reasons.map((r) => <li key={r}>{r}</li>)}
          </ul>
          <p className="mt-4 text-[15px]">There is nothing to make up later. The rest of your week stays as it is.</p>
          <button type="button" onClick={onClose} className="rc-press mt-5 w-full min-h-12 rounded-full text-[16px] font-semibold text-white" style={{ background: 'var(--rc-blue)' }}>OK, I will rest</button>
          <button type="button" onClick={runAnyway} disabled={busy} className="rc-press mt-2 w-full min-h-12 rounded-full text-[15px] font-medium" style={{ color: 'var(--rc-ink-2)' }}>{busy ? 'Saving' : 'Put the run back, I want to run'}</button>
          <p role="alert" className="mt-2 text-[15px] font-medium empty:hidden" style={{ color: 'var(--rc-bad)' }}>{error}</p>
        </>
      )}
    </BottomSheet>
  );
}

/** A clear need does not wait for a tap: the server checks it again, skips the run, and the screen reloads. */
export function useCoachDecides(conflict: DayConflict | null, onChanged: () => Promise<unknown> | void) {
  const day = conflict?.mustRest ? conflict.day : null;
  useEffect(() => {
    if (!day) return;
    let live = true;
    void answer(day, 'coach').then((problem) => { if (live && !problem) return onChanged(); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per day, not per render
  }, [day]);
}

/** What he chose, in one sentence. */
export function choiceText(d: Decision): string {
  if (d.by === 'coach') return `Your coach took ${d.planned} off today.`;
  const said = d.verdict === 'REST' ? 'rest' : 'keep it easy';
  return {
    rest: `You chose to rest. Planned was: ${d.planned}.`,
    easy: `You chose an easy run. Planned was: ${d.planned}.`,
    move: `You moved ${d.planned.split(',')[0]} to ${d.movedTo ? fmtDay(d.movedTo) : 'another day'}.`,
    keep: `The recovery check said ${said}. You chose to run as planned.`,
  }[d.choice];
}

/** Takes today's choice back, so the question is open again. */
export function ChangeChoice({ day, label = 'Change my choice', onChanged, className, style }: { day: string; label?: string; onChanged: () => Promise<unknown> | void; className?: string; style?: React.CSSProperties }) {
  const [state, setState] = useState<'idle' | 'busy' | string>('idle');
  const undo = async () => {
    setState('busy');
    const problem = await answer(day, 'undo');
    if (!problem) await onChanged();
    setState(problem ?? 'idle');
  };
  return (
    <>
      <button type="button" onClick={undo} disabled={state === 'busy'} className={className} style={style}>{state === 'busy' ? 'Undoing' : label}</button>
      <span role="alert" className="text-[14px] empty:hidden">{state !== 'idle' && state !== 'busy' ? state : ''}</span>
    </>
  );
}

/** At the top of today's session sheet, wherever it is opened from. */
export function AdviceBanner({ advice, onDecide }: { advice: TodayAdvice | null; onDecide: () => void }) {
  if (!advice?.conflict && !advice?.decision) return null;
  const c = advice.conflict;
  return (
    <div className="mb-5 p-4 rounded-[14px]" style={{ background: 'var(--rc-orange-soft)' }}>
      <p className="text-[16px] font-semibold">{c ? (c.verdict === 'REST' ? 'Advice for today: rest instead' : 'Advice for today: keep it easy') : choiceText(advice.decision!)}</p>
      <p className="text-[14px] mt-1">{(c ?? advice.decision!).reasons[0]}</p>
      {c && <button type="button" onClick={onDecide} className="mt-3 min-h-11 px-5 rounded-full text-[15px] font-semibold text-white" style={{ background: 'var(--rc-blue)' }}>Choose what to do</button>}
    </div>
  );
}

/** Opens the pop-up by itself once per question (`id`); after that the button on the screen opens it. */
export function useAskOnce(id: string | null, ask: () => void) {
  useEffect(() => {
    if (!id) return;
    const key = 'rc-day-asked';
    try { if (localStorage.getItem(key) === id) return; } catch { return; } // no storage: the button is still there
    const t = setTimeout(() => {
      if (document.querySelector('dialog[open], [role="dialog"]')) return;
      try { localStorage.setItem(key, id); } catch { /* asked again next time */ }
      ask();
    }, 900);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per day, not per render
  }, [id]);
}
