/**
 * Refresh tokens and spent authorization codes (`runcoach.mcp_oauth_grants`).
 * Hashes only. See the migration 20261211_mcp_oauth_grants.sql for the model.
 */

import { randomUUID } from 'crypto';
import { supabase } from '@/lib/db/supabase';
import { hashToken, newRefreshToken, TTL } from './tokens';

/** Marks a code spent. False when it was already redeemed (unique hash). */
export async function spendCode(code: string, userId: string, clientId: string): Promise<boolean> {
  const { error } = await supabase.from('mcp_oauth_grants').insert({
    kind: 'code',
    token_hash: hashToken(code),
    user_id: userId,
    client_id: clientId,
    family_id: randomUUID(),
    expires_at: new Date(Date.now() + TTL.code * 1000).toISOString(),
    used_at: new Date().toISOString(),
  });
  if (!error) return true;
  if (error.code === '23505') return false; // unique_violation: replayed code
  throw error;
}

export async function issueRefreshToken(userId: string, clientId: string, familyId: string = randomUUID()): Promise<{ token: string; familyId: string }> {
  const token = newRefreshToken();
  const { error } = await supabase.from('mcp_oauth_grants').insert({
    kind: 'refresh',
    token_hash: hashToken(token),
    user_id: userId,
    client_id: clientId,
    family_id: familyId,
    expires_at: new Date(Date.now() + TTL.refresh * 1000).toISOString(),
  });
  if (error) throw error;
  return { token, familyId };
}

export type RedeemResult =
  | { ok: true; userId: string; familyId: string }
  | { ok: false };

/**
 * Spend a refresh token. A token that is unknown, expired, for another client,
 * revoked or ALREADY USED fails; the last two also revoke its family, because
 * a used token coming back means two parties hold it.
 */
export async function redeemRefreshToken(token: string, clientId: string): Promise<RedeemResult> {
  const hash = hashToken(token);
  const { data: row, error } = await supabase
    .from('mcp_oauth_grants')
    .select('id,user_id,client_id,family_id,expires_at,used_at,revoked_at')
    .eq('kind', 'refresh')
    .eq('token_hash', hash)
    .maybeSingle();
  if (error) throw error;
  if (!row || row.client_id !== clientId) return { ok: false };
  if (row.used_at || row.revoked_at) {
    await revokeFamily(row.family_id);
    return { ok: false };
  }
  if (Date.parse(row.expires_at) <= Date.now()) return { ok: false };

  // Conditional update: of two concurrent redemptions, exactly one wins.
  const { data: spent, error: upErr } = await supabase
    .from('mcp_oauth_grants')
    .update({ used_at: new Date().toISOString() })
    .eq('id', row.id)
    .is('used_at', null)
    .is('revoked_at', null)
    .select('id');
  if (upErr) throw upErr;
  if (!spent?.length) {
    await revokeFamily(row.family_id);
    return { ok: false };
  }
  return { ok: true, userId: row.user_id, familyId: row.family_id };
}

export async function revokeFamily(familyId: string): Promise<void> {
  const { error } = await supabase
    .from('mcp_oauth_grants')
    .update({ revoked_at: new Date().toISOString() })
    .eq('family_id', familyId)
    .is('revoked_at', null);
  if (error) throw error;
}
