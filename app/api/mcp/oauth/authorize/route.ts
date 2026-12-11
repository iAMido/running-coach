/**
 * GET /api/mcp/oauth/authorize: where Claude sends the browser to connect.
 *
 * 1. The request is checked BEFORE anything else: a bad client id or a
 *    redirect URI that is not one of Claude's callbacks gets an error page,
 *    never a redirect (RFC 6749 §4.1.2.1: don't redirect to an unverified URI).
 * 2. No session → the app's Google sign-in, then back here. Only
 *    ALLOWED_EMAILS get past it, exactly as for the app itself.
 * 3. A consent page names the destination host. "Allow" is a plain link back
 *    here carrying a short-lived signed consent bound to these exact
 *    parameters and this account; only then is a code issued. A link, not a
 *    form: the app's CSP has `form-action 'self'`, which would block a form
 *    whose response redirects to claude.ai.
 */

export const runtime = 'nodejs';

import { randomUUID } from 'crypto';
import { getServerSession } from 'next-auth';
import { NextResponse } from 'next/server';
import { isEmailAllowed } from '@/lib/auth/allowlist';
import { escapeHtml, mcpSecret, notConfigured, publicOrigin, resourceUrl } from '@/lib/mcp/http';
import { isAllowedRedirectUri, redirectHost, sign, TTL, verify, type SignedPayload } from '@/lib/mcp/tokens';

interface ClientPayload extends SignedPayload { ru: string[]; name?: string }
interface ConsentPayload extends SignedPayload { sub: string; cid: string; ru: string; cc: string; st: string; res: string }

function page(title: string, bodyHtml: string, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#0b0f14;color:#e6edf3;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
main{max-width:420px;padding:32px;background:#151b23;border-radius:16px;border:1px solid #2a3340}
h1{font-size:20px;margin:0 0 12px}p{line-height:1.5;color:#b5c0cc}ul{color:#b5c0cc;padding-left:20px;line-height:1.6}
.row{display:flex;gap:12px;margin-top:24px}a.btn{flex:1;text-align:center;padding:12px;border-radius:10px;text-decoration:none;font-weight:600}
a.allow{background:#2f81f7;color:#fff}a.deny{background:#2a3340;color:#e6edf3}code{background:#0b0f14;padding:2px 6px;border-radius:6px}
</style></head><body><main>${bodyHtml}</main></body></html>`;
  return new NextResponse(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function redirectWith(redirectUri: string, params: Record<string, string>) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return NextResponse.redirect(u.toString(), { status: 302, headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(request: Request) {
  const secret = mcpSecret();
  if (!secret) return notConfigured();

  const url = new URL(request.url);
  const q = url.searchParams;
  const origin = publicOrigin(request);
  const clientId = q.get('client_id') ?? '';
  const redirectUri = q.get('redirect_uri') ?? '';

  // --- 1. client + redirect URI: errors here are shown, never redirected ---
  const client = verify<ClientPayload>(clientId, 'client', secret);
  if (!client) return page('Connection failed', '<h1>Unknown client</h1><p>Remove the connector in Claude and add it again.</p>', 400);
  if (!client.ru.includes(redirectUri) || !isAllowedRedirectUri(redirectUri)) {
    return page('Connection failed', '<h1>Redirect not allowed</h1><p>This connector only returns to Claude.</p>', 400);
  }

  const state = q.get('state') ?? '';
  const fail = (error: string, description: string) =>
    redirectWith(redirectUri, { error, error_description: description, state, iss: origin });

  if (q.get('response_type') !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.');
  const challenge = q.get('code_challenge') ?? '';
  if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return fail('invalid_request', 'PKCE with S256 is required.');
  }
  const resource = q.get('resource') ?? resourceUrl(origin);
  if (resource !== resourceUrl(origin)) return fail('invalid_target', 'Unknown resource.');

  // --- 2. who is signing in ---
  const session = await getServerSession();
  const email = session?.user?.email?.toLowerCase() ?? null;
  if (!email) {
    const signIn = new URL('/api/auth/signin', origin);
    signIn.searchParams.set('callbackUrl', `${origin}${url.pathname}${url.search}`);
    return NextResponse.redirect(signIn.toString(), { status: 302, headers: { 'Cache-Control': 'no-store' } });
  }
  if (!isEmailAllowed(email)) return fail('access_denied', 'This account is not allowed.');

  // --- 3. consent ---
  const consent = verify<ConsentPayload>(q.get('consent'), 'consent', secret);
  const consentMatches =
    consent &&
    consent.sub === email && consent.cid === clientId && consent.ru === redirectUri &&
    consent.cc === challenge && consent.st === state && consent.res === resource;

  if (q.get('deny') === '1') return fail('access_denied', 'You declined.');

  if (consentMatches) {
    const now = Math.floor(Date.now() / 1000);
    const code = sign(
      { typ: 'code', sub: email, cid: clientId, ru: redirectUri, cc: challenge, res: resource, jti: randomUUID(), exp: now + TTL.code },
      secret,
    );
    return redirectWith(redirectUri, { code, state, iss: origin });
  }

  const now = Math.floor(Date.now() / 1000);
  const token = sign({ typ: 'consent', sub: email, cid: clientId, ru: redirectUri, cc: challenge, st: state, res: resource, exp: now + TTL.consent }, secret);
  const allow = new URL(url.pathname + url.search, origin);
  allow.searchParams.set('consent', token);
  allow.searchParams.delete('deny');
  const deny = new URL(url.pathname + url.search, origin);
  deny.searchParams.delete('consent');
  deny.searchParams.set('deny', '1');

  return page(
    'Connect RunCoach',
    `<h1>Connect ${escapeHtml(client.name ?? 'Claude')} to RunCoach?</h1>
<p>Signed in as <strong>${escapeHtml(email)}</strong>. It will be able to <strong>read</strong>:</p>
<ul><li>your runs, laps and run feedback</li><li>your training plan and season plan</li><li>recovery data (sleep, HRV, resting HR)</li><li>the coach's weekly reports</li></ul>
<p>It cannot change anything. After you allow, you go back to <code>${escapeHtml(redirectHost(redirectUri))}</code>.</p>
<div class="row"><a class="btn deny" href="${escapeHtml(deny.toString())}">Cancel</a><a class="btn allow" href="${escapeHtml(allow.toString())}">Allow</a></div>`,
  );
}
