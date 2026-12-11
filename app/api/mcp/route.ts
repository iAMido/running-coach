/**
 * POST /api/mcp: the RunCoach MCP server Claude connects to.
 *
 * Streamable HTTP, stateless, JSON responses only (see lib/mcp/protocol.ts).
 * Every call needs `Authorization: Bearer <access token>` from
 * /api/mcp/oauth/token; without one the 401 points Claude at the OAuth
 * metadata, which is how the "Connect" flow starts. The user the tools read
 * is the token's subject, never a request parameter.
 */

export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextResponse } from 'next/server';
import { isEmailAllowed } from '@/lib/auth/allowlist';
import { mcpSecret, notConfigured, publicOrigin, resourceMetadataUrl, resourceUrl } from '@/lib/mcp/http';
import { handleMessage, RPC } from '@/lib/mcp/protocol';
import { MCP_TOOLS } from '@/lib/mcp/tools';
import { verify, type SignedPayload } from '@/lib/mcp/tokens';

interface AccessPayload extends SignedPayload { sub: string; aud: string }

/** Browser origins allowed to call (DNS-rebinding guard; server-to-server calls send none). */
const ALLOWED_BROWSER_ORIGINS = new Set(['https://claude.ai', 'https://claude.com']);

function unauthorized(origin: string, invalidToken: boolean) {
  const params = [`resource_metadata="${resourceMetadataUrl(origin)}"`];
  if (invalidToken) params.push('error="invalid_token"');
  return NextResponse.json(
    { error: invalidToken ? 'invalid_token' : 'unauthorized' },
    { status: 401, headers: { 'WWW-Authenticate': `Bearer ${params.join(', ')}`, 'Cache-Control': 'no-store' } },
  );
}

export async function POST(request: Request) {
  const secret = mcpSecret();
  if (!secret) return notConfigured();
  const origin = publicOrigin(request);

  const browserOrigin = request.headers.get('origin');
  if (browserOrigin && browserOrigin !== origin && !ALLOWED_BROWSER_ORIGINS.has(browserOrigin)) {
    return NextResponse.json({ error: 'forbidden_origin' }, { status: 403 });
  }

  const header = request.headers.get('authorization') ?? '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!bearer) return unauthorized(origin, false);
  const token = verify<AccessPayload>(bearer, 'access', secret);
  if (!token || token.aud !== resourceUrl(origin) || !isEmailAllowed(token.sub)) return unauthorized(origin, true);

  let message: unknown;
  try {
    message = await request.json();
  } catch {
    return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: RPC.PARSE_ERROR, message: 'Parse error' } }, { status: 400 });
  }

  const response = await handleMessage(message, MCP_TOOLS, { userId: token.sub });
  if (!response) return new NextResponse(null, { status: 202 });
  return NextResponse.json(response, { headers: { 'Cache-Control': 'no-store' } });
}

/** No server-initiated stream and no sessions (spec: 405 when not offered). */
export async function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: 'POST' } });
}

export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: 'POST' } });
}
