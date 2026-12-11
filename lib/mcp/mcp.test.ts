/**
 * Run with `bun test lib/mcp`. Covers the pure parts of the connector:
 * signed tokens, PKCE, redirect allowlist, the JSON-RPC handler and the
 * summaries the tools return.
 */

import { createHash } from 'crypto';
import { expect, test } from 'bun:test';
import { isAllowedRedirectUri, pkceMatches, requireSecret, resolveMcpSecret, sign, verify } from './tokens';
import { handleMessage, intArg, ToolInputError, type Tool } from './protocol';
import { addDays, paceStr, planWeekView, sundayOf, summarizeRun, weeklyVolume, weeksUntil } from './summaries';
import type { PlanWeek, Run } from '@/lib/db/types';

const SECRET = 'x'.repeat(48);

// ── tokens ─────────────────────────────────────────────────────────────

test('a signed token verifies only as its own type and only with the same secret', () => {
  const t = sign({ typ: 'access', sub: 'a@b.c', exp: 2_000_000_000 }, SECRET);
  expect(verify(t, 'access', SECRET)?.sub).toBe('a@b.c');
  expect(verify(t, 'code', SECRET)).toBeNull();
  expect(verify(t, 'access', 'y'.repeat(48))).toBeNull();
});

test('a tampered payload fails', () => {
  const t = sign({ typ: 'access', sub: 'a@b.c', exp: 2_000_000_000 }, SECRET);
  const [p, , s] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ typ: 'access', sub: 'evil@x.y', exp: 2_000_000_000 })).toString('base64url');
  expect(verify(`${p}.${forged}.${s}`, 'access', SECRET)).toBeNull();
});

test('expiry is enforced, and every non-client token needs one', () => {
  const t = sign({ typ: 'code', exp: 100 }, SECRET);
  expect(verify(t, 'code', SECRET, 99)).not.toBeNull();
  expect(verify(t, 'code', SECRET, 100)).toBeNull();
  expect(verify(sign({ typ: 'access' }, SECRET), 'access', SECRET)).toBeNull();
  expect(verify(sign({ typ: 'client', ru: [] }, SECRET), 'client', SECRET)).not.toBeNull();
});

test('a missing or short secret refuses to run', () => {
  expect(() => requireSecret(undefined)).toThrow();
  expect(() => requireSecret('short')).toThrow();
  expect(requireSecret(SECRET)).toBe(SECRET);
});

test('PKCE S256 matches the RFC 7636 example and nothing else', () => {
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge);
  expect(pkceMatches(verifier, challenge)).toBe(true);
  expect(pkceMatches(`${verifier}x`, challenge)).toBe(false);
  expect(pkceMatches(null, challenge)).toBe(false);
  expect(pkceMatches('short', challenge)).toBe(false);
});

test("only Claude's callbacks and loopback /callback on any port are allowed", () => {
  expect(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
  expect(isAllowedRedirectUri('https://claude.com/api/mcp/auth_callback')).toBe(true);
  expect(isAllowedRedirectUri('http://localhost:3118/callback')).toBe(true);
  expect(isAllowedRedirectUri('http://127.0.0.1:50123/callback')).toBe(true);
  expect(isAllowedRedirectUri('https://claude.ai.evil.com/api/mcp/auth_callback')).toBe(false);
  expect(isAllowedRedirectUri('https://evil.com/callback')).toBe(false);
  expect(isAllowedRedirectUri('http://localhost:3118/other')).toBe(false);
  expect(isAllowedRedirectUri('http://user:pw@localhost:1/callback')).toBe(false);
  expect(isAllowedRedirectUri('http://localhost.evil.com/callback')).toBe(false);
  expect(isAllowedRedirectUri('not a url')).toBe(false);
});

// ── protocol ───────────────────────────────────────────────────────────

const echo: Tool = {
  definition: {
    name: 'echo', title: 'Echo', description: 'd',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true, destructiveHint: false },
  },
  async handler(args, ctx) {
    if (args.bad) throw new ToolInputError('bad input');
    if (args.boom) throw new Error('select * from secret_table failed');
    return { user: ctx.userId, n: intArg(args, 'n', 1, 1, 5) };
  },
};
const ctx = { userId: 'me@x.y' };
const quiet = () => {};

test('initialize negotiates a supported protocol version, else the latest', async () => {
  const a = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, [echo], ctx);
  expect((a?.result as { protocolVersion: string }).protocolVersion).toBe('2025-06-18');
  const b = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, [echo], ctx);
  expect((b?.result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
});

test('notifications and client responses get no body', async () => {
  expect(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, [echo], ctx)).toBeNull();
  expect(await handleMessage({ jsonrpc: '2.0', id: 5, result: {} }, [echo], ctx)).toBeNull();
});

test('tools/list and tools/call; the user comes from the context, not arguments', async () => {
  const list = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, [echo], ctx);
  expect((list?.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual(['echo']);
  const call = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { n: 3, userId: 'other@x.y' } } }, [echo], ctx);
  const r = call?.result as { structuredContent: { user: string; n: number }; isError: boolean };
  expect(r.isError).toBe(false);
  expect(r.structuredContent).toEqual({ user: 'me@x.y', n: 3 });
});

test('input errors reach the model; internal errors do not leak', async () => {
  const bad = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { n: 9 } } }, [echo], ctx, quiet);
  expect((bad?.result as { isError: boolean; content: { text: string }[] }).content[0].text).toBe('n must be between 1 and 5');
  const boom = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { boom: true } } }, [echo], ctx, quiet);
  const text = (boom?.result as { content: { text: string }[] }).content[0].text;
  expect(text).not.toContain('secret_table');
});

test('unknown method, unknown tool, batch and junk are JSON-RPC errors', async () => {
  expect((await handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, [echo], ctx))?.error?.code).toBe(-32601);
  expect((await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope' } }, [echo], ctx))?.error?.code).toBe(-32602);
  expect((await handleMessage([{ jsonrpc: '2.0', id: 1, method: 'ping' }], [echo], ctx))?.error?.code).toBe(-32600);
  expect((await handleMessage('hello', [echo], ctx))?.error?.code).toBe(-32600);
});

// ── summaries ──────────────────────────────────────────────────────────

test('date helpers: Sunday weeks and weeks to race', () => {
  expect(sundayOf('2026-12-11')).toBe('2026-12-06'); // Friday → Sunday
  expect(sundayOf('2026-12-06')).toBe('2026-12-06');
  expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  expect(weeksUntil('2026-12-11', '2027-07-03')).toBe(29);
  expect(weeksUntil('2026-12-11', null)).toBeNull();
});

test('paceStr rounds seconds and never prints :60', () => {
  expect(paceStr(5.5)).toBe('5:30');
  expect(paceStr(5.999)).toBe('6:00');
  expect(paceStr(null)).toBeNull();
  expect(paceStr(0)).toBeNull();
});

test('weekly volume: Israel dates, empty weeks kept, unmeasured climb stays null', () => {
  const runs = [
    // Saturday 23:30 Israel = Saturday 21:30 UTC: still the week of Dec 6.
    { date: '2026-12-12T21:30:00Z', distance_km: 10, duration_min: 60, elevation_gain_m: null },
    // Sunday 00:30 Israel = Saturday 22:30 UTC: belongs to the NEXT week.
    { date: '2026-12-12T22:30:00Z', distance_km: 5, duration_min: 30, elevation_gain_m: 100 },
    { date: '2026-12-01T05:00:00Z', distance_km: 21.1, duration_min: 130, elevation_gain_m: 300 },
  ] as Run[];
  const w = weeklyVolume(runs, 3, '2026-12-13');
  expect(w.map((x) => x.week_start)).toEqual(['2026-12-13', '2026-12-06', '2026-11-29']);
  expect(w[0]).toMatchObject({ complete: false, runs: 1, distance_km: 5, elevation_gain_m: 100 });
  expect(w[1]).toMatchObject({ complete: true, runs: 1, distance_km: 10, elevation_gain_m: null, longest_run_km: 10 });
  expect(w[2]).toMatchObject({ runs: 1, distance_km: 21.1, elevation_gain_m: 300 });
});

test('summarizeRun keeps nulls as null and reads the date in Israel time', () => {
  const s = summarizeRun({ id: 'r1', date: '2026-11-30T22:15:00Z', distance_km: 8.04, duration_min: 45.2, avg_pace_min_km: 5.62, pct_z2: 70.4 } as Run);
  expect(s.date).toBe('2026-12-01');
  expect(s.start_time).toBe('00:15');
  expect(s.pace_min_km).toBe('5:37');
  expect(s.avg_hr).toBeNull();
  expect(s.elevation_gain_m).toBeNull();
  expect(s.hr_zones_pct).toEqual({ z2: 70 });
});

test('plan week view: calendar order with dates, rest days filled, steps summarised', () => {
  const week = {
    week_number: 6, phase: 'Base', focus: 'Aerobic', total_km: 40,
    workouts: {
      Monday: { type: 'Easy', distance: '8 km', target_hr: 'Z2 (130-145)' },
      thursday: { type: 'Hills', steps: [{ kind: 'repeat', reps: 6 }, { kind: 'work', sec: 45, cue: 'Hard uphill' }] },
    },
  } as unknown as PlanWeek;
  const v = planWeekView(week, '2026-12-13');
  expect(v.days.map((d) => d.date)).toEqual(['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19']);
  expect(v.days[0].type).toBe('Rest');
  expect(v.days[1]).toMatchObject({ day: 'Monday', type: 'Easy', distance: '8 km' });
  expect((v.days[4] as { steps: string[] }).steps).toEqual(['repeat 6x', 'work 45 s Hard uphill']);
});

test('signing key: MCP_AUTH_SECRET wins, else derived from NEXTAUTH_SECRET', () => {
  expect(resolveMcpSecret(SECRET, 'x'.repeat(40))).toBe(SECRET);
  const derived = resolveMcpSecret(undefined, 'nextauth-secret-value-long-enough');
  expect(derived).toHaveLength(64);
  expect(derived).not.toContain('nextauth');
  expect(resolveMcpSecret(undefined, 'nextauth-secret-value-long-enough')).toBe(derived);
  expect(resolveMcpSecret(undefined, 'short')).toBeUndefined();
  expect(resolveMcpSecret(undefined, undefined)).toBeUndefined();
});
