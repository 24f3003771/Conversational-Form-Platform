// End-to-end test of Google Sheets sync against a mock Google API (no Google account needed).
// It starts its own FormChat server on a throwaway database; run with: node scripts/sheets-smoke.mjs
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const PORT = 4090, MOCK = 4091, BASE = `http://127.0.0.1:${PORT}`;
const OK_ID = 'okSheet_abcdefghijklmnopqrstuvwxyz0123', NO_ID = 'forbiddenSheet_abcdefghijklmnopqrstuvw';
const assert = (c, m) => { if (!c) throw new Error('FAIL: ' + m); console.log('ok  -', m); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(150); } return false; };

// ---------- fake service account + mock Google ----------
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'formchat-sheets-'));
const SA_EMAIL = 'formchat-bot@test-project.iam.gserviceaccount.com';
fs.writeFileSync(path.join(dir, 'sa.json'), JSON.stringify({ type: 'service_account', client_email: SA_EMAIL, private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: 'https://oauth2.googleapis.com/token' }));

const sheet = { title: 'Pricing responses', tabs: { Sheet1: { gid: 0, rows: [] }, 'Other data': { gid: 777, rows: [['Name', 'Score']] } } };
const mock = { failAppends: false, valueInputOptions: new Set(), tokenRequests: 0 };
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const tabOf = range => range.match(/^'((?:[^']|'')+)'!/)[1].replace(/''/g, "'");

http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/token') {
    const jwt = new URLSearchParams(body).get('assertion') || '';
    const [h, p, s] = jwt.split('.');
    const valid = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s || '', 'base64url'));
    const claims = JSON.parse(Buffer.from(p || 'e30', 'base64url').toString());
    if (!valid || claims.iss !== SA_EMAIL || !claims.scope.includes('spreadsheets')) return json(res, 400, { error: 'invalid_grant' });
    mock.tokenRequests++;
    return json(res, 200, { access_token: 'mock-token', expires_in: 3600, token_type: 'Bearer' });
  }
  if (req.headers.authorization !== 'Bearer mock-token') return json(res, 401, { error: { message: 'unauthenticated' } });
  const m = url.pathname.match(/^\/v4\/spreadsheets\/([^/]+?)(?:\/values\/(.+?)(:append)?)?$/);
  if (!m) return json(res, 404, { error: { message: 'no route' } });
  const id = decodeURIComponent(m[1]);
  if (id === NO_ID) return json(res, 403, { error: { message: 'The caller does not have permission' } });
  if (id !== OK_ID) return json(res, 404, { error: { message: 'Requested entity was not found.' } });
  if (!m[2]) return json(res, 200, { properties: { title: sheet.title }, sheets: Object.entries(sheet.tabs).map(([title, t]) => ({ properties: { sheetId: t.gid, title } })) });
  const range = decodeURIComponent(m[2]), tab = sheet.tabs[tabOf(range)];
  if (req.method === 'GET') return json(res, 200, { range, values: tab.rows.slice(0, 2).map(r => r.slice(0, 2)) });
  mock.valueInputOptions.add(url.searchParams.get('valueInputOption'));
  const values = JSON.parse(body).values;
  if (req.method === 'PUT') { tab.rows[0] = values[0]; return json(res, 200, { updatedRows: 1 }); }
  if (m[3]) {
    if (mock.failAppends) return json(res, 503, { error: { message: 'Backend Error' } });
    tab.rows.push(...values); return json(res, 200, { updates: { updatedRows: values.length } });
  }
  json(res, 400, { error: { message: 'bad' } });
}).listen(MOCK, '127.0.0.1');

// ---------- FormChat server ----------
const child = spawn(process.execPath, ['--no-warnings', 'src/server.js'], {
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', FORMCHAT_DATA_DIR: path.join(dir, 'data'), GOOGLE_SERVICE_ACCOUNT_FILE: path.join(dir, 'sa.json'),
    GOOGLE_SHEETS_API_BASE: `http://127.0.0.1:${MOCK}`, GOOGLE_TOKEN_URL: `http://127.0.0.1:${MOCK}/token`, FORMCHAT_SHEETS_RETRY_SECONDS: '1', FORMCHAT_SHEETS_POLL_MS: '400' },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const cleanup = () => { child.kill(); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {} };
process.on('exit', cleanup);

try {
  assert(await until(async () => (await fetch(`${BASE}/healthz`).catch(() => null))?.ok), 'FormChat started with a Google service account');
  const KEY = fs.readFileSync(path.join(dir, 'data', 'dev-credentials.txt'), 'utf8').match(/FORMCHAT_API_KEY=(\S+)/)[1];
  const api = async (method, p, body) => { const r = await fetch(`${BASE}/api/v1${p}`, { method, headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

  const cfg = (await api('GET', '/integrations/google')).body;
  assert(cfg.configured && cfg.service_account_email === SA_EMAIL, 'server reports Sheets configured with the robot email');

  const form = (await api('POST', '/forms', { title: 'Sync test', fields: [
    { id: 'name', type: 'short_text', label: 'Name', required: true }, { id: 'score', type: 'number', label: 'Score' },
    { id: 'tags', type: 'checkbox', label: 'Tags', options: ['A', 'B', 'C'] }, { id: 'agree', type: 'checkbox', label: 'I agree' }] })).body;
  const pub = (await api('POST', `/forms/${form.id}/publish`)).body;
  const slug = pub.public_url.split('/f/')[1];
  const submit = answers => fetch(`${BASE}/api/v1/public/forms/${slug}/submit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answers }) }).then(r => r.json());
  await submit({ name: '=HYPERLINK("http://evil")', score: 7, tags: ['A', 'C'], agree: true });
  await submit({ name: 'Asha', score: 9 });

  const before = (await api('GET', `/forms/${form.id}`)).body.sheet;
  assert(before.configured && !before.connected && before.service_account_email === SA_EMAIL, 'get_form shows sheet not connected yet + email to share with');

  const forbidden = await api('PUT', `/forms/${form.id}/sheet`, { url: `https://docs.google.com/spreadsheets/d/${NO_ID}/edit` });
  assert(forbidden.status === 403 && forbidden.body.message.includes(SA_EMAIL), 'unshared sheet: clear "share with <email>" error');
  const badUrl = await api('PUT', `/forms/${form.id}/sheet`, { url: 'https://example.com/not-a-sheet' });
  assert(badUrl.status === 400, 'non-Sheets link rejected');
  const busy = await api('PUT', `/forms/${form.id}/sheet`, { url: `https://docs.google.com/spreadsheets/d/${OK_ID}/edit#gid=777` });
  assert(busy.status === 409, 'tab that already has other data is refused (no overwriting)');

  const con = await api('PUT', `/forms/${form.id}/sheet`, { url: `https://docs.google.com/spreadsheets/d/${OK_ID}/edit#gid=0` });
  assert(con.status === 200 && con.body.connected && con.body.backfilled === 2 && con.body.sheet_tab === 'Sheet1', 'connected; 2 existing responses queued for backfill');
  const rows = sheet.tabs.Sheet1.rows;
  assert(await until(() => rows.length === 3), 'backfill: header + 2 rows appear in the sheet');
  assert(rows[0].join('|') === 'Submitted at (UTC)|Response ID|Name|Score|Tags|I agree', 'header row has the question labels');
  const evil = rows.find(r => String(r[2]).startsWith('='));
  assert(evil && evil[3] === 7 && evil[4] === 'A; C' && evil[5] === 'Yes', 'values mapped: number, multi-select joined, checkbox → Yes');
  assert(mock.valueInputOptions.size === 1 && mock.valueInputOptions.has('RAW'), 'all writes use RAW (formula text is stored, never executed)');

  await submit({ name: 'Ravi', score: 5 });
  assert(await until(() => rows.length === 4), 'new response appears as a row within seconds');

  await api('PATCH', `/forms/${form.id}`, { operations: [{ op: 'add_field', field: { id: 'city', type: 'short_text', label: 'City' } }] });
  await submit({ name: 'Meena', city: 'Lucknow' });
  assert(await until(() => rows.length === 5), 'response after a form edit is synced');
  assert(rows[0].at(-1) === 'City' && rows.at(-1).at(-1) === 'Lucknow', 'new question added as a new column at the end');

  mock.failAppends = true;
  await submit({ name: 'During outage' });
  assert(await until(async () => (await api('GET', `/forms/${form.id}/sheet`)).body.last_error), 'Google outage: error recorded, row kept in queue');
  const mid = (await api('GET', `/forms/${form.id}/sheet`)).body;
  assert(mid.pending_rows === 1 && rows.length === 5, 'nothing lost or duplicated while failing');
  mock.failAppends = false;
  assert(await until(() => rows.length === 6, 8000), 'automatic retry delivers the row once Google is back');
  const after = (await api('GET', `/forms/${form.id}/sheet`)).body;
  assert(!after.last_error && after.pending_rows === 0, 'status back to "up to date"');

  const off = await api('DELETE', `/forms/${form.id}/sheet`);
  assert(off.status === 200 && !off.body.connected, 'disconnect works');
  await submit({ name: 'After disconnect' });
  await sleep(1200);
  assert(rows.length === 6, 'no rows added after disconnect');
  assert(mock.tokenRequests === 1, 'Google sign-in token reused (1 sign-in for the whole run)');
  console.log('\nAll Google Sheets checks passed.');
} catch (e) { console.error(e.message); process.exitCode = 1; }
finally { process.exit(); }
