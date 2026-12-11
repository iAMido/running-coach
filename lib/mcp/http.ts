/**
 * URL and response helpers shared by the MCP route and its OAuth endpoints.
 */

import { NextResponse } from 'next/server';
import { requireSecret, resolveMcpSecret } from './tokens';

/**
 * The public origin. `MCP_PUBLIC_ORIGIN` pins it (a custom domain behind a
 * proxy); otherwise the request's own origin, which on Vercel is the host the
 * caller used. The OAuth `resource` must equal the URL entered in Claude
 * exactly, so connect with the same host this resolves to.
 */
export function publicOrigin(request: Request): string {
  const pinned = process.env.MCP_PUBLIC_ORIGIN?.trim();
  if (pinned) return pinned.replace(/\/+$/, '');
  return new URL(request.url).origin;
}

export const MCP_PATH = '/api/mcp';
export const resourceUrl = (origin: string) => `${origin}${MCP_PATH}`;
export const resourceMetadataUrl = (origin: string) => `${origin}/.well-known/oauth-protected-resource${MCP_PATH}`;
export const authorizeUrl = (origin: string) => `${origin}${MCP_PATH}/oauth/authorize`;
export const tokenUrl = (origin: string) => `${origin}${MCP_PATH}/oauth/token`;
export const registerUrl = (origin: string) => `${origin}${MCP_PATH}/oauth/register`;

export const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

/** The signing key, or null when it is not configured (every endpoint then answers 503). */
export function mcpSecret(): string | null {
  try {
    return requireSecret(resolveMcpSecret(process.env.MCP_AUTH_SECRET, process.env.NEXTAUTH_SECRET));
  } catch (e) {
    console.error(String(e));
    return null;
  }
}

export function notConfigured() {
  return NextResponse.json(
    { error: 'temporarily_unavailable', error_description: 'The connector is not configured on this deployment.' },
    { status: 503, headers: NO_STORE },
  );
}

/** RFC 6749 §5.2 error body. */
export function oauthError(error: string, description: string, status = 400) {
  return NextResponse.json({ error, error_description: description }, { status, headers: NO_STORE });
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
