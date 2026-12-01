// Remote MCP endpoint (Streamable HTTP, stateless): POST <app>/mcp.
// Auth: Authorization: Bearer <OAuth access token> (claude.ai, ChatGPT, Claude Code)
// or <workspace API key> (scripts, local tools). Tools call the REST API with the
// same credential, so the AI gets exactly the caller's workspace, role and scopes.
import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer } from '../mcp/tools.js';
import { resolveBearer, bearerFrom } from './auth.js';
import { rateLimited } from './forms.js';
import { MCP_RESOURCE, RESOURCE_METADATA_URL } from './oauth.js';
import { PORT } from './config.js';

const INTERNAL_API = `http://127.0.0.1:${PORT}`;
const rpcError = (res, status, code, message) =>
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });

export const mcpHttp = express.Router();

mcpHttp.post('/', express.json({ limit: '1mb' }), async (req, res) => {
  const token = bearerFrom(req);
  const principal = resolveBearer(token);
  // OAuth tokens must have been issued for this resource (audience check, RFC 8707).
  if (!principal || (principal.kind === 'oauth' && principal.resource !== MCP_RESOURCE)) {
    res.set('WWW-Authenticate', `Bearer resource_metadata="${RESOURCE_METADATA_URL}"${token ? ', error="invalid_token"' : ''}`);
    return rpcError(res, 401, -32001, token ? 'Invalid or expired token' : 'Authentication required');
  }
  if (rateLimited(`mcp:${principal.id}`, 300, 60_000)) return rpcError(res, 429, -32002, 'Too many MCP requests');

  const server = buildServer({ apiUrl: INTERNAL_API, apiKey: token });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  const t = Date.now();
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('MCP request failed', err);
    if (!res.headersSent) rpcError(res, 500, -32603, 'Internal error');
  } finally {
    const calls = [].concat(req.body || []).filter(m => m?.method === 'tools/call').map(m => m.params?.name);
    if (calls.length) console.log(`MCP tools/call ${calls.join(',')} ${Date.now() - t}ms (${principal.kind})`);
  }
});

// Stateless server: no SSE stream or session to resume or delete.
mcpHttp.all('/', (_req, res) => { res.set('Allow', 'POST'); rpcError(res, 405, -32000, 'Method not allowed'); });
