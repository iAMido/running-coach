/**
 * GET /.well-known/oauth-protected-resource[/api/mcp]
 *
 * RFC 9728 protected resource metadata for the MCP connector. The 401 from
 * /api/mcp points here; Claude reads `authorization_servers[0]` and goes on
 * to /.well-known/oauth-authorization-server. Served with and without the
 * path suffix because clients probe both.
 */

export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { publicOrigin, resourceUrl } from '@/lib/mcp/http';
import { MCP_SCOPE } from '@/lib/mcp/tokens';

export async function GET(request: Request) {
  const origin = publicOrigin(request);
  return NextResponse.json(
    {
      resource: resourceUrl(origin),
      authorization_servers: [origin],
      scopes_supported: [MCP_SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'RunCoach',
    },
    { headers: { 'Cache-Control': 'public, max-age=3600' } },
  );
}
