/**
 * Signed, self-contained OAuth artefacts for the MCP connector (pure, tested).
 *
 * Format: `rc1.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>`. Every
 * payload carries `typ`, so a client id can never be replayed as an access
 * token, a code as a consent, and so on. The key is MCP_AUTH_SECRET when set,
 * else a separate key derived from NEXTAUTH_SECRET (see resolveMcpSecret); the
 * raw NextAuth key never signs MCP tokens. Rotating it revokes every client, code and access token
 * at once; refresh tokens live in `runcoach.mcp_oauth_grants` and are revoked
 * there.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

export type TokenType = 'client' | 'code' | 'consent' | 'access';

export interface SignedPayload {
  typ: TokenType;
  /** Expiry, seconds since epoch. Absent only on client ids. */
  exp?: number;
  [key: string]: unknown;
}

const PREFIX = 'rc1';

const b64url = (buf: Buffer) => buf.toString('base64url');

function mac(body: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`${PREFIX}.${body}`).digest();
}

/** Refuses an empty or short secret: a missing env var must never mint tokens. */
/**
 * The signing key. MCP_AUTH_SECRET wins when set. Otherwise a key is derived
 * from NEXTAUTH_SECRET (HMAC with a fixed label), so the connector needs no
 * new env var and its key is never the NextAuth key itself. Rotating
 * NEXTAUTH_SECRET then also invalidates every connector token.
 */
export function resolveMcpSecret(mcpSecret: string | undefined, nextAuthSecret: string | undefined): string | undefined {
  if (mcpSecret) return mcpSecret;
  if (!nextAuthSecret || nextAuthSecret.length < 16) return undefined;
  return createHmac('sha256', nextAuthSecret).update('runcoach-mcp-signing-key-v1').digest('hex');
}

export function requireSecret(secret: string | undefined): string {
  if (!secret || secret.length < 32) {
    throw new Error('MCP_AUTH_SECRET is not set (or shorter than 32 characters): the MCP connector is disabled');
  }
  return secret;
}

export function sign(payload: SignedPayload, secret: string): string {
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  return `${PREFIX}.${body}.${b64url(mac(body, secret))}`;
}

/**
 * The payload when the signature, type and expiry all check out; otherwise
 * null. Never says which check failed: callers answer with one generic error.
 */
export function verify<T extends SignedPayload>(
  token: string | null | undefined,
  typ: TokenType,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): T | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return null;
  const [, body, sig] = parts;
  const expected = mac(body, secret);
  const provided = Buffer.from(sig, 'base64url');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
  let payload: SignedPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || payload.typ !== typ) return null;
  if (typ !== 'client') {
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
  }
  return payload as T;
}

/** PKCE S256 (RFC 7636 §4.6). Only S256 is offered; `plain` is refused. */
export function pkceMatches(verifier: string | null | undefined, challenge: string): boolean {
  if (!verifier || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

/** Opaque random refresh token; only its hash is stored. */
export function newRefreshToken(): string {
  return `rcr_${b64url(randomBytes(32))}`;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// ─────────────────────────────────────────────────────────────────────────
// Redirect URIs. Only Claude's own callbacks are accepted, at registration
// AND at authorize: a stranger cannot register a client that sends a code to
// their own server, so a phished consent click delivers nothing to them.
// ─────────────────────────────────────────────────────────────────────────

const HOSTED_CALLBACKS = new Set([
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
]);

/**
 * Claude's hosted callback, or Claude Code's RFC 8252 loopback redirect
 * (`http://localhost:<any port>/callback` or `http://127.0.0.1:<port>/callback`).
 */
export function isAllowedRedirectUri(uri: string): boolean {
  if (HOSTED_CALLBACKS.has(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  return (
    u.protocol === 'http:' &&
    (u.hostname === 'localhost' || u.hostname === '127.0.0.1') &&
    u.pathname === '/callback' &&
    !u.username && !u.password && !u.hash
  );
}

/** The host to show on the consent screen (the MCP spec asks for it). */
export function redirectHost(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return uri;
  }
}

/** Lifetimes, seconds. */
export const TTL = {
  code: 120,
  consent: 600,
  access: 60 * 60,
  refresh: 30 * 24 * 60 * 60,
} as const;

export const MCP_SCOPE = 'runcoach.read';
