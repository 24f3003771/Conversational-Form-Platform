// One place that turns a Bearer token into a principal. Accepts workspace API keys
// (fc_…) and OAuth access tokens (fco_…). OAuth scope caps the role: a token without
// forms:write can only read, whatever the user's role is.
import { db, sha256 } from './db.js';

export function resolveBearer(token) {
  if (!token) return null;
  if (token.startsWith('fco_')) {
    const t = db.prepare(`SELECT t.client_id, t.user_id, t.workspace_id, t.scope, t.resource, t.expires_at, m.role
      FROM oauth_tokens t JOIN memberships m ON m.user_id = t.user_id AND m.workspace_id = t.workspace_id
      WHERE t.token_hash = ? AND t.kind = 'access' AND t.revoked = 0`).get(sha256(token));
    if (!t || Date.parse(t.expires_at) <= Date.now()) return null;
    const scopes = t.scope.split(' ');
    return {
      kind: 'oauth', id: `oauth:${t.client_id}:${t.user_id}`, workspace_id: t.workspace_id, user_id: t.user_id,
      role: scopes.includes('forms:write') ? t.role : 'viewer', scopes, resource: t.resource,
    };
  }
  const k = db.prepare(`SELECT k.id, k.workspace_id, k.user_id, m.role FROM api_keys k
    JOIN memberships m ON m.user_id = k.user_id AND m.workspace_id = k.workspace_id
    WHERE k.hashed_secret = ?`).get(sha256(token));
  if (!k) return null;
  db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), k.id);
  return { kind: 'api_key', ...k };
}

export const bearerFrom = req => (req.get('authorization') || '').match(/^Bearer\s+(\S+)$/i)?.[1] ?? null;
