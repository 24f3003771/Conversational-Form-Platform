// OAuth 2.1 authorization server for AI connectors (claude.ai custom connectors,
// ChatGPT apps, Claude Code), following the MCP authorization spec:
//  - Protected resource metadata (RFC 9728) and authorization server metadata (RFC 8414)
//  - Dynamic client registration (RFC 7591)
//  - Authorization code + PKCE (S256 only), resource indicators (RFC 8707)
//  - Short-lived access tokens, rotating refresh tokens, revocation (RFC 7009)
// Prototype sign-in is email + password; Google SSO / Keycloak replaces it later.
import express from 'express';
import crypto from 'node:crypto';
import { db, now, sha256, verifyPassword } from './db.js';
import { rateLimited } from './forms.js';
import { BASE_URL } from './config.js';

export const MCP_RESOURCE = `${BASE_URL}/mcp`;
export const RESOURCE_METADATA_URL = `${BASE_URL}/.well-known/oauth-protected-resource/mcp`;
export const SCOPES = {
  'forms:read': 'See your forms and their responses',
  'forms:write': 'Create, edit, publish, close and archive forms',
};
const ACCESS_TTL_S = 3600, REFRESH_TTL_S = 30 * 86400, CODE_TTL_S = 120;
const AUTH_METHODS = ['none', 'client_secret_basic', 'client_secret_post'];

const rand = prefix => `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
const later = s => new Date(Date.now() + s * 1000).toISOString();
const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const normResource = r => String(r).replace(/\/+$/, '');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const oerr = (res, status, error, error_description) => res.status(status).json({ error, ...(error_description ? { error_description } : {}) });
const ipOf = req => req.ip || 'unknown';

// ---------- Discovery ----------
export const wellKnown = express.Router();
const resourceMeta = (_req, res) => res.json({
  resource: MCP_RESOURCE, authorization_servers: [BASE_URL], scopes_supported: Object.keys(SCOPES),
  bearer_methods_supported: ['header'], resource_name: 'FormChat',
});
wellKnown.get('/oauth-protected-resource', resourceMeta);
wellKnown.get('/oauth-protected-resource/mcp', resourceMeta);
wellKnown.get('/oauth-authorization-server', (_req, res) => res.json({
  issuer: BASE_URL,
  authorization_endpoint: `${BASE_URL}/oauth/authorize`,
  token_endpoint: `${BASE_URL}/oauth/token`,
  registration_endpoint: `${BASE_URL}/oauth/register`,
  revocation_endpoint: `${BASE_URL}/oauth/revoke`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: AUTH_METHODS,
  revocation_endpoint_auth_methods_supported: AUTH_METHODS,
  scopes_supported: Object.keys(SCOPES),
  authorization_response_iss_parameter_supported: true,
}));

export const oauth = express.Router();

// ---------- Dynamic client registration ----------
function validRedirect(u) {
  let p;
  try { p = new URL(u); } catch { return false; }
  if (p.hash) return false;
  if (p.protocol === 'https:') return true;
  if (p.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(p.hostname);
  return !['javascript:', 'data:', 'file:', 'vbscript:'].includes(p.protocol); // native app custom schemes
}

oauth.post('/register', express.json({ limit: '32kb' }), (req, res) => {
  if (rateLimited(`oauth-reg:${ipOf(req)}`, 30, 3600_000)) return oerr(res, 429, 'slow_down', 'Too many registrations');
  const b = req.body || {};
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(u => typeof u === 'string' && u.length < 2000 && validRedirect(u))) {
    return oerr(res, 400, 'invalid_redirect_uri', 'redirect_uris must be https URLs (http only for localhost)');
  }
  const method = b.token_endpoint_auth_method ?? 'client_secret_basic';
  if (!AUTH_METHODS.includes(method)) return oerr(res, 400, 'invalid_client_metadata', `token_endpoint_auth_method must be one of ${AUTH_METHODS.join(', ')}`);
  const grants = b.grant_types ?? ['authorization_code', 'refresh_token'];
  if (!Array.isArray(grants) || !grants.every(g => ['authorization_code', 'refresh_token'].includes(g))) return oerr(res, 400, 'invalid_client_metadata', 'Unsupported grant_types');
  const name = String(b.client_name || 'Unnamed AI client').slice(0, 100);
  const id = rand('fcc_').slice(0, 36);
  const secret = method === 'none' ? null : rand('fcs_');
  db.prepare('INSERT INTO oauth_clients VALUES (?,?,?,?,?,?)').run(id, name, JSON.stringify(uris), secret ? sha256(secret) : null, method, now());
  res.status(201).json({
    client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000),
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: name, redirect_uris: uris, token_endpoint_auth_method: method, grant_types: grants, response_types: ['code'],
  });
});

// ---------- Authorization (sign-in + consent) ----------
const AUTH_PARAMS = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

function checkRequest(p) {
  const client = db.prepare('SELECT * FROM oauth_clients WHERE id = ?').get(String(p.client_id || ''));
  if (!client) return { fatal: 'This app is not registered with FormChat (unknown client_id).' };
  if (!JSON.parse(client.redirect_uris).includes(p.redirect_uri)) return { fatal: 'The redirect address does not match what this app registered.' };
  if (p.response_type !== 'code') return { client, error: 'unsupported_response_type' };
  if (p.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge || '')) return { client, error: 'invalid_request', desc: 'PKCE with S256 is required' };
  if (p.resource && normResource(p.resource) !== MCP_RESOURCE) return { client, error: 'invalid_target', desc: `resource must be ${MCP_RESOURCE}` };
  const scopes = String(p.scope || Object.keys(SCOPES).join(' ')).split(/\s+/).filter(Boolean);
  if (!scopes.length || scopes.some(s => !SCOPES[s])) return { client, error: 'invalid_scope', desc: `Supported scopes: ${Object.keys(SCOPES).join(' ')}` };
  return { client, scope: [...new Set(scopes)].join(' ') };
}

function redirectBack(res, p, params) {
  const url = new URL(p.redirect_uri);
  for (const [k, v] of Object.entries({ ...params, state: p.state, iss: BASE_URL })) if (v != null && v !== '') url.searchParams.set(k, v);
  res.redirect(302, url.toString());
}

function consentPage(res, p, { client, scope, error, email = '', workspaces, status = 200 }) {
  res.set({ 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", 'Cache-Control': 'no-store' });
  const hidden = AUTH_PARAMS.map(k => p[k] != null ? `<input type="hidden" name="${k}" value="${esc(p[k])}">` : '').join('');
  const host = (() => { try { return new URL(p.redirect_uri).host || p.redirect_uri; } catch { return p.redirect_uri; } })();
  res.status(status).send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to FormChat</title><style>
:root{--bg:#f6f7fb;--card:#fff;--text:#1a1d29;--muted:#5d6475;--border:#d7dbe6;--accent:#4f46e5;--err:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#0f1117;--card:#181b24;--text:#eceef4;--muted:#a3a9b8;--border:#2e3342;--accent:#8b85ff;--err:#ff7a6e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:440px;margin:0 auto;padding:40px 16px}.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:24px}
h1{font-size:1.3rem;margin:0 0 6px}p{margin:0 0 14px}.muted{color:var(--muted);font-size:.9rem}ul{padding-left:20px;margin:0 0 18px}
label{display:block;font-weight:600;margin:12px 0 4px}input:not([type=hidden]),select{width:100%;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px 12px}
.row{display:flex;gap:10px;margin-top:20px}button{flex:1;font:inherit;font-weight:600;border-radius:8px;padding:11px;cursor:pointer;border:1px solid var(--border);background:var(--card);color:var(--text)}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}.err{color:var(--err);font-weight:600}
input:focus-visible,select:focus-visible,button:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
</style></head><body><main><div class="card">
<h1>Connect ${esc(client.client_name)} to FormChat</h1>
<p class="muted">After you sign in, it will be able to:</p>
<ul>${scope.split(' ').map(s => `<li>${esc(SCOPES[s])}</li>`).join('')}</ul>
<p class="muted">You will be sent back to <strong>${esc(host)}</strong>. Only allow apps you trust.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
<form method="post" action="/oauth/authorize">${hidden}
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required value="${esc(email)}">
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
${workspaces ? `<label for="workspace">Workspace</label><select id="workspace" name="workspace_id">${workspaces.map(w => `<option value="${esc(w.id)}">${esc(w.name)} (${esc(w.role)})</option>`).join('')}</select>` : ''}
<div class="row"><button type="submit" name="decision" value="deny" formnovalidate>Deny</button><button class="primary" type="submit" name="decision" value="allow">Allow</button></div>
</form></div></main></body></html>`);
}

const fatalPage = (res, msg) => res.status(400).set('X-Frame-Options', 'DENY').type('html')
  .send(`<!doctype html><meta charset="utf-8"><title>Cannot connect</title><body style="font:16px system-ui;max-width:480px;margin:40px auto;padding:0 16px"><h1>Cannot connect this app</h1><p>${esc(msg)}</p></body>`);

oauth.get('/authorize', (req, res) => {
  const p = Object.fromEntries(AUTH_PARAMS.map(k => [k, req.query[k] != null ? String(req.query[k]) : undefined]));
  const c = checkRequest(p);
  if (c.fatal) return fatalPage(res, c.fatal);
  if (c.error) return redirectBack(res, p, { error: c.error, error_description: c.desc });
  consentPage(res, p, c);
});

oauth.post('/authorize', express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
  const p = Object.fromEntries(AUTH_PARAMS.map(k => [k, req.body[k] != null ? String(req.body[k]) : undefined]));
  const c = checkRequest(p);
  if (c.fatal) return fatalPage(res, c.fatal);
  if (c.error) return redirectBack(res, p, { error: c.error, error_description: c.desc });
  if (req.body.decision !== 'allow') return redirectBack(res, p, { error: 'access_denied', error_description: 'The user denied access' });

  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 254);
  if (rateLimited(`login-ip:${ipOf(req)}`, 10, 60_000) || rateLimited(`login-email:${email}`, 10, 15 * 60_000)) {
    return consentPage(res, p, { ...c, email, error: 'Too many sign-in attempts. Wait a few minutes and try again.', status: 429 });
  }
  const user = db.prepare('SELECT * FROM users WHERE lower(email) = ?').get(email);
  if (!verifyPassword(req.body.password || '', user?.password_hash)) {
    return consentPage(res, p, { ...c, email, error: 'Email or password is incorrect.', status: 401 });
  }
  const workspaces = db.prepare(`SELECT w.id, w.name, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.user_id = ? ORDER BY w.name`).all(user.id);
  if (!workspaces.length) return consentPage(res, p, { ...c, email, error: 'Your account is not a member of any workspace.', status: 403 });
  let ws = workspaces[0];
  if (workspaces.length > 1) {
    ws = workspaces.find(w => w.id === req.body.workspace_id);
    if (!ws) return consentPage(res, p, { ...c, email, workspaces, error: 'Choose a workspace, then allow again.' });
  }
  const code = rand('fca_');
  db.prepare('INSERT INTO oauth_codes VALUES (?,?,?,?,?,?,?,?,?,0)').run(sha256(code), c.client.id, user.id, ws.id,
    p.redirect_uri, p.code_challenge, c.scope, MCP_RESOURCE, later(CODE_TTL_S));
  db.prepare('INSERT INTO audit_log (workspace_id, actor, action, target, details, at) VALUES (?,?,?,?,?,?)')
    .run(ws.id, `${user.id} via oauth`, 'oauth.authorize', c.client.id, JSON.stringify({ client: c.client.client_name, scope: c.scope }), now());
  redirectBack(res, p, { code });
});

// ---------- Token ----------
function authenticateClient(req) {
  let id = req.body.client_id, secret = req.body.client_secret;
  const basic = (req.get('authorization') || '').match(/^Basic\s+(\S+)$/i);
  if (basic) {
    const [u, s] = Buffer.from(basic[1], 'base64').toString().split(':');
    id = decodeURIComponent(u || ''); secret = decodeURIComponent(s || '');
  }
  const client = db.prepare('SELECT * FROM oauth_clients WHERE id = ?').get(String(id || ''));
  if (!client) return null;
  if (client.token_endpoint_auth_method === 'none') return client;
  return secret && safeEq(sha256(String(secret)), client.secret_hash) ? client : null;
}

function issueTokens(clientId, userId, workspaceId, scope) {
  const access = rand('fco_'), refresh = rand('fcr_'), t = now();
  const ins = db.prepare('INSERT INTO oauth_tokens VALUES (?,?,?,?,?,?,?,?,0,?)');
  ins.run(sha256(access), 'access', clientId, userId, workspaceId, scope, MCP_RESOURCE, later(ACCESS_TTL_S), t);
  ins.run(sha256(refresh), 'refresh', clientId, userId, workspaceId, scope, MCP_RESOURCE, later(REFRESH_TTL_S), t);
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope };
}

oauth.post('/token', express.urlencoded({ extended: false, limit: '16kb' }), express.json({ limit: '16kb' }), (req, res) => {
  res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
  req.body ||= {};
  if (rateLimited(`oauth-token:${ipOf(req)}`, 60, 60_000)) return oerr(res, 429, 'slow_down');
  const client = authenticateClient(req);
  if (!client) return res.set('WWW-Authenticate', 'Basic realm="formchat"') && oerr(res, 401, 'invalid_client', 'Client authentication failed');
  if (req.body.resource && normResource(req.body.resource) !== MCP_RESOURCE) return oerr(res, 400, 'invalid_target');

  if (req.body.grant_type === 'authorization_code') {
    const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(sha256(String(req.body.code || '')));
    if (!row || row.client_id !== client.id) return oerr(res, 400, 'invalid_grant', 'Unknown authorization code');
    if (row.used) {
      // Code replay: revoke everything issued to this client for this user (RFC 6749 §4.1.2).
      db.prepare('UPDATE oauth_tokens SET revoked = 1 WHERE client_id = ? AND user_id = ?').run(client.id, row.user_id);
      return oerr(res, 400, 'invalid_grant', 'Authorization code already used');
    }
    db.prepare('UPDATE oauth_codes SET used = 1 WHERE code_hash = ?').run(row.code_hash);
    if (Date.parse(row.expires_at) <= Date.now()) return oerr(res, 400, 'invalid_grant', 'Authorization code expired');
    if (req.body.redirect_uri !== row.redirect_uri) return oerr(res, 400, 'invalid_grant', 'redirect_uri mismatch');
    const verifier = String(req.body.code_verifier || '');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEq(crypto.createHash('sha256').update(verifier).digest('base64url'), row.code_challenge)) {
      return oerr(res, 400, 'invalid_grant', 'PKCE verification failed');
    }
    return res.json(issueTokens(client.id, row.user_id, row.workspace_id, row.scope));
  }

  if (req.body.grant_type === 'refresh_token') {
    const row = db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'").get(sha256(String(req.body.refresh_token || '')));
    if (!row || row.client_id !== client.id || row.revoked || Date.parse(row.expires_at) <= Date.now()) return oerr(res, 400, 'invalid_grant', 'Invalid refresh token');
    let scope = row.scope;
    if (req.body.scope) {
      const asked = String(req.body.scope).split(/\s+/).filter(Boolean);
      if (!asked.every(s => row.scope.split(' ').includes(s))) return oerr(res, 400, 'invalid_scope', 'Cannot widen scope on refresh');
      scope = asked.join(' ');
    }
    db.prepare('UPDATE oauth_tokens SET revoked = 1 WHERE token_hash = ?').run(row.token_hash); // rotate
    return res.json(issueTokens(client.id, row.user_id, row.workspace_id, scope));
  }
  oerr(res, 400, 'unsupported_grant_type');
});

oauth.post('/revoke', express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
  req.body ||= {};
  const client = authenticateClient(req);
  if (!client) return oerr(res, 401, 'invalid_client');
  db.prepare('UPDATE oauth_tokens SET revoked = 1 WHERE token_hash = ? AND client_id = ?').run(sha256(String(req.body.token || '')), client.id);
  res.status(200).end();
});

// CORS for endpoints browser-based MCP clients call directly. No cookies are used anywhere.
export function connectorCors(req, res, next) {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id, accept',
    'Access-Control-Expose-Headers': 'WWW-Authenticate, mcp-session-id',
  });
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
}
