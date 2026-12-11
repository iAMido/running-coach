-- MCP connector (Claude) OAuth state: single-use authorization codes and
-- rotating refresh tokens. Only SHA-256 hashes are stored, never a token.
--
-- kind = 'code':    inserted when a code is redeemed; the unique hash makes a
--                   second redemption fail (codes are single use, RFC 6749 §4.1.2).
-- kind = 'refresh': one row per issued refresh token. Redeeming marks it used
--                   and issues the next one in the same family. Presenting a
--                   used or revoked token revokes the whole family (reuse
--                   detection, OAuth 2.1 §4.3.1).
-- Revoke every connection: update runcoach.mcp_oauth_grants set revoked_at = now()
--   where kind = 'refresh' and revoked_at is null;  (and rotate MCP_AUTH_SECRET
--   to also kill access tokens issued in the last hour)

create table if not exists runcoach.mcp_oauth_grants (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('code', 'refresh')),
  token_hash  text not null unique,
  user_id     text not null,
  client_id   text not null,
  family_id   uuid not null,
  expires_at  timestamptz not null,
  used_at     timestamptz,
  revoked_at  timestamptz,
  created_at  timestamptz not null default now()
);

create index if not exists mcp_oauth_grants_family on runcoach.mcp_oauth_grants (family_id);
create index if not exists mcp_oauth_grants_expiry on runcoach.mcp_oauth_grants (expires_at);

-- Service role only (the app's server client). No policies = anon and
-- authenticated see nothing.
alter table runcoach.mcp_oauth_grants enable row level security;
revoke all on runcoach.mcp_oauth_grants from anon, authenticated;
