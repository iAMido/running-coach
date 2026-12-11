/**
 * POST /api/mcp/oauth/register: Dynamic Client Registration (RFC 7591).
 *
 * Stateless: the client id IS the signed list of redirect URIs, so nothing is
 * stored and a flood of registrations costs nothing. Only Claude's own
 * callbacks are accepted (`isAllowedRedirectUri`): registering is open, but a
 * client can only ever send codes back to Claude.
 */

export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { mcpSecret, NO_STORE, notConfigured, oauthError } from '@/lib/mcp/http';
import { isAllowedRedirectUri, sign } from '@/lib/mcp/tokens';

export async function POST(request: Request) {
  const secret = mcpSecret();
  if (!secret) return notConfigured();

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return oauthError('invalid_client_metadata', 'Body must be JSON.');
  }

  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5 || !uris.every((u) => typeof u === 'string')) {
    return oauthError('invalid_redirect_uri', 'redirect_uris must be a list of 1 to 5 URLs.');
  }
  const bad = (uris as string[]).find((u) => !isAllowedRedirectUri(u));
  if (bad) return oauthError('invalid_redirect_uri', 'Only Claude callback URLs can be registered.');

  const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 80) : 'Claude';
  const issuedAt = Math.floor(Date.now() / 1000);
  const clientId = sign({ typ: 'client', ru: uris as string[], name, iat: issuedAt }, secret);

  return NextResponse.json(
    {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_name: name,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      // Public client whatever was asked for: PKCE replaces the secret (RFC 7591 §3.2.1 lets the server override).
      token_endpoint_auth_method: 'none',
    },
    { status: 201, headers: NO_STORE },
  );
}
