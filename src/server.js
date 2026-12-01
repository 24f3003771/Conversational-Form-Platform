import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { seed } from './db.js';
import { api } from './api.js';
import { pub, pages } from './public.js';
import { ApiError } from './errors.js';
import { mcpHttp } from './mcp-http.js';
import { oauth, wellKnown, connectorCors } from './oauth.js';
import { PORT, BASE_URL } from './config.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback');
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  const t = Date.now();
  res.on('finish', () => { if (req.path.startsWith('/api')) console.log(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - t}ms`); });
  next();
});

app.get('/', (_req, res) => res.redirect('/dashboard'));
app.get('/dashboard', (_req, res) => res.sendFile(path.join(root, 'public', 'dashboard.html')));
app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.use(['/.well-known', '/oauth/token', '/oauth/register', '/oauth/revoke', '/mcp'], connectorCors);
app.use('/.well-known', wellKnown);
app.use('/oauth', oauth);
app.use('/mcp', mcpHttp);
app.use('/api/v1/public', pub);
app.use('/api/v1', api);
app.use(pages);

app.use((_req, _res, next) => next(new ApiError(404, 'not_found', 'Not found')));
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err.type === 'entity.parse.failed') err = new ApiError(400, 'bad_request', 'Body is not valid JSON');
  if (err.type === 'entity.too.large') err = new ApiError(413, 'too_large', 'Request body is too large');
  if (!(err instanceof ApiError)) { console.error(err); err = new ApiError(500, 'internal', 'Something went wrong'); }
  res.status(err.status).json({ code: err.code, message: err.message, details: err.details ?? null });
});

const credFile = seed();
// On the beta server HOST=127.0.0.1 so only Caddy (HTTPS) can reach the app.
app.listen(PORT, process.env.HOST || '0.0.0.0', () => {
  console.log(`FormChat running at ${BASE_URL}  (dashboard: ${BASE_URL}/dashboard, MCP: ${BASE_URL}/mcp)`);
  if (credFile) console.log(`First run: dev API key written to ${credFile}`);
});
