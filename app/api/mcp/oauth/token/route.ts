/**
 * POST /api/mcp/oauth/token: code exchange and refresh (RFC 6749 §4.1.3, §6).
 *
 * Form-encoded, as Claude sends it (JSON accepted too). Public clients: no
 * secret, PKCE instead. Access tokens are signed and live an hour; refresh
 * tokens are opaque, stored hashed, single use and rotated on every refresh,
 * with reuse revoking the whole chain. The account is re-checked against
 * ALLOWED_EMAILS on every exchange, so removing it cuts Claude off within the
 * hour.
 */

export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { isEmailAllowed } from '@/lib/auth/allowlist';
import { issueRefreshToken, redeemRefreshToken, spendCode } from '@/lib/mcp/grants';
import { mcpSecret, NO_STORE, notConfigured, oauthError, publicOrigin, resourceUrl } from '@/lib/mcp/http';
import { MCP_SCOPE, pkceMatches, sign, TTL, verify, type SignedPayload } from '@/lib/mcp/tokens';

interface CodePayload extends SignedPayload { sub: string; cid: string; ru: string; cc: string; res: string }

async function readParams(request: Request): Promise<URLSearchParams> {
  const type = request.headers.get('content-type') ?? '';
  if (type.includes('application/json')) {
    const body = await request.json().catch(() => ({}));
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(body ?? {})) if (typeof v === 'string') p.set(k, v);
    return p;
  }
  return new URLSearchParams(await request.text());
}

function tokens(secret: string, userId: string, clientId: string, resource: string, refresh: string) {
  const now = Math.floor(Date.now() / 1000);
  const access = sign({ typ: 'access', sub: userId, cid: clientId, aud: resource, scope: MCP_SCOPE, exp: now + TTL.access }, secret);
  return NextResponse.json(
    { access_token: access, token_type: 'Bearer', expires_in: TTL.access, refresh_token: refresh, scope: MCP_SCOPE },
    { headers: NO_STORE },
  );
}

export async function POST(request: Request) {
  const secret = mcpSecret();
  if (!secret) return notConfigured();
  const p = await readParams(request);
  const origin = publicOrigin(request);
  const resource = resourceUrl(origin);
  const clientId = p.get('client_id') ?? '';

  if (!verify(clientId, 'client', secret)) return oauthError('invalid_client', 'Unknown client.', 401);
  const requested = p.get('resource');
  if (requested && requested !== resource) return oauthError('invalid_target', 'Unknown resource.');

  try {
    switch (p.get('grant_type')) {
      case 'authorization_code': {
        const code = verify<CodePayload>(p.get('code'), 'code', secret);
        if (!code || code.cid !== clientId || code.ru !== p.get('redirect_uri') || code.res !== resource) {
          return oauthError('invalid_grant', 'The code is invalid or expired.');
        }
        if (!pkceMatches(p.get('code_verifier'), code.cc)) return oauthError('invalid_grant', 'PKCE verification failed.');
        if (!isEmailAllowed(code.sub)) return oauthError('invalid_grant', 'This account is not allowed.');
        if (!(await spendCode(p.get('code')!, code.sub, clientId))) return oauthError('invalid_grant', 'The code was already used.');
        const { token } = await issueRefreshToken(code.sub, clientId);
        return tokens(secret, code.sub, clientId, resource, token);
      }
      case 'refresh_token': {
        const presented = p.get('refresh_token');
        if (!presented) return oauthError('invalid_request', 'refresh_token is required.');
        const redeemed = await redeemRefreshToken(presented, clientId);
        if (!redeemed.ok || !isEmailAllowed(redeemed.userId)) return oauthError('invalid_grant', 'The refresh token is invalid, expired or revoked.');
        const { token } = await issueRefreshToken(redeemed.userId, clientId, redeemed.familyId);
        return tokens(secret, redeemed.userId, clientId, resource, token);
      }
      default:
        return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
    }
  } catch (e) {
    console.error('mcp token endpoint failed:', e);
    return oauthError('server_error', 'Try again shortly.', 500);
  }
}
