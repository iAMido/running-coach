/**
 * GET /.well-known/oauth-authorization-server
 *
 * RFC 8414 metadata for the connector's small authorization server. Sign-in
 * itself is the app's existing Google login + ALLOWED_EMAILS; this server only
 * turns that session into tokens for Claude. Public clients with PKCE (S256)
 * only, registered through DCR (RFC 7591). CIMD is not advertised, so Claude
 * falls back to DCR.
 */

export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { authorizeUrl, publicOrigin, registerUrl, tokenUrl } from '@/lib/mcp/http';
import { MCP_SCOPE } from '@/lib/mcp/tokens';

export async function GET(request: Request) {
  const origin = publicOrigin(request);
  return NextResponse.json(
    {
      issuer: origin,
      authorization_endpoint: authorizeUrl(origin),
      token_endpoint: tokenUrl(origin),
      registration_endpoint: registerUrl(origin),
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [MCP_SCOPE, 'offline_access'],
      authorization_response_iss_parameter_supported: true,
    },
    { headers: { 'Cache-Control': 'public, max-age=3600' } },
  );
}
