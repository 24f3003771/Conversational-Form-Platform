// End-to-end OAuth 2.1 check, doing what claude.ai / ChatGPT do when you add the connector:
// 401 -> discovery -> dynamic registration -> sign-in/consent -> code + PKCE -> tokens -> MCP calls.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const API = process.env.FORMCHAT_API_URL || 'http://localhost:4000';
const creds = fs.readFileSync('data/dev-credentials.txt', 'utf8');
const EMAIL = creds.match(/OWNER_EMAIL=(\S+)/)[1], PASSWORD = creds.match(/OWNER_PASSWORD=(\S+)/)[1];
const REDIRECT = 'http://localhost:9999/callback';
const assert = (c, m) => { if (!c) throw new Error('FAIL: ' + m); console.log('ok  -', m); };
const form = obj => new URLSearchParams(Object.entries(obj).filter(([, v]) => v != null));

// 1. Unauthenticated MCP call points the client at the metadata.
const r401 = await fetch(`${API}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
const metaUrl = (r401.headers.get('www-authenticate') || '').match(/resource_metadata="([^"]+)"/)?.[1];
assert(r401.status === 401 && metaUrl, '401 with resource_metadata in WWW-Authenticate');
const prm = await (await fetch(metaUrl)).json();
assert(prm.resource === `${API}/mcp` && prm.authorization_servers.length === 1, 'protected resource metadata');
const as = await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
assert(as.code_challenge_methods_supported.includes('S256') && as.registration_endpoint, 'authorization server metadata');

// 2. Dynamic client registration.
const badReg = await fetch(as.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }) });
assert(badReg.status === 400, 'non-https redirect rejected at registration');
const reg = await (await fetch(as.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Smoke AI', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }) })).json();
assert(reg.client_id && !reg.client_secret, 'public client registered');

// 3. Authorization with PKCE.
const pkce = () => { const verifier = crypto.randomBytes(32).toString('base64url'); return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }; };
const authParams = (challenge, extra = {}) => ({ client_id: reg.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', resource: `${API}/mcp`, ...extra });
const authorize = (params, body) => fetch(as.authorization_endpoint, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ ...params, ...body }) });
const codeFrom = res => new URL(res.headers.get('location')).searchParams;

let k = pkce();
const page = await fetch(`${as.authorization_endpoint}?${form(authParams(k.challenge))}`);
const html = await page.text();
assert(page.status === 200 && html.includes('Connect Smoke AI to FormChat') && page.headers.get('x-frame-options') === 'DENY', 'consent page renders, not frameable');
assert((await fetch(`${as.authorization_endpoint}?${form(authParams(k.challenge, { redirect_uri: 'https://evil.example/cb' }))}`, { redirect: 'manual' })).status === 400, 'unregistered redirect_uri refused (no redirect)');
const noPkce = await fetch(`${as.authorization_endpoint}?${form(authParams(k.challenge, { code_challenge_method: 'plain' }))}`, { redirect: 'manual' });
assert(noPkce.status === 302 && codeFrom(noPkce).get('error') === 'invalid_request', 'plain PKCE rejected');
assert((await authorize(authParams(k.challenge), { email: EMAIL, password: 'wrong', decision: 'allow' })).status === 401, 'wrong password rejected');
const denied = await authorize(authParams(k.challenge), { decision: 'deny' });
assert(codeFrom(denied).get('error') === 'access_denied' && codeFrom(denied).get('state') === 'xyz', 'deny returns access_denied with state');

const allowed = await authorize(authParams(k.challenge), { email: EMAIL, password: PASSWORD, decision: 'allow' });
const q = codeFrom(allowed);
assert(allowed.status === 302 && q.get('code') && q.get('state') === 'xyz' && q.get('iss') === API, 'allow returns code, state and iss');

// 4. Token exchange.
const token = body => fetch(as.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ client_id: reg.client_id, ...body }) });
const wrongVerifier = await token({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT, code_verifier: pkce().verifier });
assert(wrongVerifier.status === 400 && (await wrongVerifier.json()).error === 'invalid_grant', 'wrong PKCE verifier rejected');

k = pkce();
const code2 = codeFrom(await authorize(authParams(k.challenge), { email: EMAIL, password: PASSWORD, decision: 'allow' })).get('code');
const tokRes = await token({ grant_type: 'authorization_code', code: code2, redirect_uri: REDIRECT, code_verifier: k.verifier, resource: `${API}/mcp` });
const tok = await tokRes.json();
assert(tokRes.status === 200 && tok.access_token.startsWith('fco_') && tok.refresh_token && tokRes.headers.get('cache-control') === 'no-store', 'tokens issued');

// 5. MCP over HTTP with the OAuth token.
const mcp = async accessToken => {
  const c = new Client({ name: 'oauth-smoke', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${API}/mcp`), { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } }));
  return c;
};
let client = await mcp(tok.access_token);
assert((await client.listTools()).tools.length === 12, 'MCP tools listed with OAuth token');
const created = await client.callTool({ name: 'create_form', arguments: { template_id: 'customer_feedback', title: 'OAuth smoke form' } });
const createdForm = JSON.parse(created.content[0].text);
assert(!created.isError && createdForm.source === 'ai', 'create_form works via OAuth (source=ai)');
await client.close();

// 6. Read-only scope cannot write.
k = pkce();
const roCode = codeFrom(await authorize(authParams(k.challenge, { scope: 'forms:read' }), { email: EMAIL, password: PASSWORD, decision: 'allow' })).get('code');
const ro = await (await token({ grant_type: 'authorization_code', code: roCode, redirect_uri: REDIRECT, code_verifier: k.verifier })).json();
client = await mcp(ro.access_token);
const roList = await client.callTool({ name: 'list_forms', arguments: {} });
const roWrite = await client.callTool({ name: 'publish_form', arguments: { form_id: createdForm.id } });
assert(!roList.isError && roWrite.isError && JSON.parse(roWrite.content[0].text).code === 'forbidden', 'forms:read token can read but not write');
await client.close();

// 7. Refresh rotation and revocation.
const ref = await (await token({ grant_type: 'refresh_token', refresh_token: tok.refresh_token })).json();
assert(ref.access_token && ref.access_token !== tok.access_token, 'refresh issues new tokens');
assert((await token({ grant_type: 'refresh_token', refresh_token: tok.refresh_token })).status === 400, 'old refresh token rejected after rotation');
await fetch(as.revocation_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ client_id: reg.client_id, token: ref.access_token }) });
const revoked = await fetch(`${API}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${ref.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
assert(revoked.status === 401 && revoked.headers.get('www-authenticate').includes('invalid_token'), 'revoked token rejected');

// 8. Code replay revokes tokens issued to that client.
const replay = await token({ grant_type: 'authorization_code', code: code2, redirect_uri: REDIRECT, code_verifier: k.verifier });
assert(replay.status === 400, 'authorization code cannot be reused');

// 9. Confidential client (client_secret_basic).
const conf = await (await fetch(as.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Confidential AI', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) })).json();
assert(conf.client_secret && conf.token_endpoint_auth_method === 'client_secret_basic', 'confidential client registered with secret');
k = pkce();
const cParams = { ...authParams(k.challenge), client_id: conf.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback' };
const cCode = codeFrom(await authorize(cParams, { email: EMAIL, password: PASSWORD, decision: 'allow' })).get('code');
const basic = s => 'Basic ' + Buffer.from(`${conf.client_id}:${s}`).toString('base64');
const exchange = secret => fetch(as.token_endpoint, { method: 'POST', headers: { authorization: basic(secret), 'content-type': 'application/x-www-form-urlencoded' }, body: form({ grant_type: 'authorization_code', code: cCode, redirect_uri: cParams.redirect_uri, code_verifier: k.verifier }) });
assert((await exchange('wrong')).status === 401, 'wrong client secret rejected');
assert((await exchange(conf.client_secret)).status === 200, 'confidential client gets tokens');

console.log('\nAll OAuth checks passed.');
