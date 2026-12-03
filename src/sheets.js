// Google Sheets sync: every response to a linked form is appended to a Google Sheet.
// FormChat's own database stays the source of truth; the sheet is a live copy.
// Auth: a Google service account (JSON key at GOOGLE_SERVICE_ACCOUNT_FILE). The user
// shares their sheet with the service account's email as Editor, like sharing with a colleague.
// Delivery: a small persistent queue with retries and backoff, so a Google outage never loses rows.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { db, now } from './db.js';
import { currentSchema } from './forms.js';
import { ApiError } from './errors.js';

const KEY_FILE = process.env.GOOGLE_SERVICE_ACCOUNT_FILE;
const API = (process.env.GOOGLE_SHEETS_API_BASE || 'https://sheets.googleapis.com').replace(/\/$/, '');
const RETRY_BASE_S = Number(process.env.FORMCHAT_SHEETS_RETRY_SECONDS || 15);
const POLL_MS = Number(process.env.FORMCHAT_SHEETS_POLL_MS || 15000);
const BATCH = 200;

let creds = null;
function loadCreds() {
  if (creds !== null) return creds;
  creds = false;
  if (!KEY_FILE) return creds;
  try {
    const j = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
    if (!j.client_email || !j.private_key) throw new Error('key file has no client_email/private_key');
    creds = { email: j.client_email, key: j.private_key, tokenUri: process.env.GOOGLE_TOKEN_URL || j.token_uri || 'https://oauth2.googleapis.com/token' };
  } catch (e) { console.error(`Google Sheets sync disabled: cannot read ${KEY_FILE}: ${e.message}`); }
  return creds;
}

export const sheetsConfig = () => { const c = loadCreds(); return { configured: !!c, service_account_email: c ? c.email : null }; };
const notConfigured = () => new ApiError(503, 'sheets_not_configured', 'Google Sheets is not set up on this server yet. An admin must add a Google service account key (see deploy/DEPLOY.md, "Google Sheets sync").');

// ---------- Google auth (service account JWT -> access token) ----------
let token = null;
async function accessToken() {
  const c = loadCreds();
  if (!c) throw notConfigured();
  if (token && token.exp > Date.now() + 60_000) return token.value;
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: c.email, scope: 'https://www.googleapis.com/auth/spreadsheets', aud: c.tokenUri, iat, exp: iat + 3600 })}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned), c.key).toString('base64url');
  const r = await fetch(c.tokenUri, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Google sign-in failed: ${j.error_description || j.error || r.status}`);
  token = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return token.value;
}

async function gapi(method, path, body) {
  const r = await fetch(API + path, {
    method, headers: { authorization: `Bearer ${await accessToken()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { if (r.status === 401) token = null; throw Object.assign(new Error(j.error?.message || `Google API error ${r.status}`), { status: r.status }); }
  return j;
}

function friendly(e) {
  if (e instanceof ApiError) return e;
  const email = loadCreds()?.email;
  if (e.status === 403) return new ApiError(403, 'sheet_forbidden', `FormChat can't edit this sheet. In Google Sheets click Share, add ${email} as an Editor, then try again.`);
  if (e.status === 404) return new ApiError(404, 'sheet_not_found', 'That Google Sheet was not found. Check the link.');
  return new ApiError(502, 'sheets_error', `Google Sheets error: ${e.message}`);
}

export function parseSheetUrl(u) {
  const s = String(u || '').trim();
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/) || s.match(/^([a-zA-Z0-9_-]{30,})$/);
  if (!m) throw new ApiError(400, 'bad_request', 'That does not look like a Google Sheets link (it should contain /spreadsheets/d/…).');
  const gid = s.match(/[#&?]gid=(\d+)/)?.[1];
  return { id: m[1], gid: gid != null ? Number(gid) : null };
}

const quoteTab = t => `'${t.replace(/'/g, "''")}'`;
const valuesPath = (id, range) => `/v4/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}`;
const headerRow = (schema, columns) => ['Submitted at (UTC)', 'Response ID', ...columns.map(id => schema.fields.find(f => f.id === id)?.label || id)];

function cellValue(v, fileNames) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(x => fileNames.get(x) || x).join('; ');
  if (v === true) return 'Yes';
  if (v === false) return 'No';
  return typeof v === 'number' ? v : String(v);
}

// ---------- link / unlink ----------
export async function connectSheet(form, url, { backfill = true } = {}) {
  if (!loadCreds()) throw notConfigured();
  const { id, gid } = parseSheetUrl(url);
  let meta, first;
  try {
    meta = await gapi('GET', `/v4/spreadsheets/${encodeURIComponent(id)}?fields=properties.title,sheets.properties(sheetId,title)`);
  } catch (e) { throw friendly(e); }
  const tab = (gid != null && meta.sheets?.find(s => s.properties.sheetId === gid)) || meta.sheets?.[0];
  if (!tab) throw new ApiError(400, 'bad_request', 'That spreadsheet has no tabs.');
  const tabTitle = tab.properties.title;
  try { first = await gapi('GET', valuesPath(id, `${quoteTab(tabTitle)}!A1:B2`)); } catch (e) { throw friendly(e); }
  const rows = first.values || [];
  const ours = rows[0]?.[0] === 'Submitted at (UTC)';
  if (rows.length && !ours) throw new ApiError(409, 'sheet_not_empty', `The tab "${tabTitle}" already has other data. Use a new, empty sheet or add an empty tab and link that tab.`);

  const schema = currentSchema(form);
  const columns = schema.fields.map(f => f.id);
  try { await gapi('PUT', `${valuesPath(id, `${quoteTab(tabTitle)}!A1`)}?valueInputOption=RAW`, { values: [headerRow(schema, columns)] }); } catch (e) { throw friendly(e); }

  db.prepare(`INSERT INTO sheet_links (form_id, spreadsheet_id, spreadsheet_title, sheet_title, columns, created_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(form_id) DO UPDATE SET spreadsheet_id = excluded.spreadsheet_id,
    spreadsheet_title = excluded.spreadsheet_title, sheet_title = excluded.sheet_title, columns = excluded.columns,
    created_at = excluded.created_at, last_synced_at = NULL, last_error = NULL, last_error_at = NULL`)
    .run(form.id, id, meta.properties?.title ?? null, tabTitle, JSON.stringify(columns), now());
  db.prepare('DELETE FROM sheet_queue WHERE form_id = ?').run(form.id);
  // Copy existing responses only into a fresh tab, so relinking never duplicates rows.
  let backfilled = 0;
  if (backfill && rows.length <= 1) {
    const ins = db.prepare('INSERT OR IGNORE INTO sheet_queue (form_id, submission_id, next_at) VALUES (?,?,?)');
    for (const s of db.prepare('SELECT id FROM submissions WHERE form_id = ? ORDER BY created_at, id').all(form.id)) { ins.run(form.id, s.id, now()); backfilled++; }
  }
  kick();
  return { ...sheetStatus(form), backfilled };
}

export function disconnectSheet(form) {
  db.prepare('DELETE FROM sheet_queue WHERE form_id = ?').run(form.id);
  db.prepare('DELETE FROM sheet_links WHERE form_id = ?').run(form.id);
}

export function sheetStatus(form) {
  const base = sheetsConfig();
  const l = db.prepare('SELECT * FROM sheet_links WHERE form_id = ?').get(form.id);
  if (!l) return { ...base, connected: false };
  const pending = db.prepare('SELECT COUNT(*) AS n FROM sheet_queue WHERE form_id = ?').get(form.id).n;
  return {
    ...base, connected: true, spreadsheet_title: l.spreadsheet_title, sheet_tab: l.sheet_title,
    url: `https://docs.google.com/spreadsheets/d/${l.spreadsheet_id}/edit`, pending_rows: pending,
    last_synced_at: l.last_synced_at, last_error: l.last_error, last_error_at: l.last_error_at,
  };
}

// Called after every successful submission.
export function enqueueSubmission(formId, submissionId) {
  if (!db.prepare('SELECT 1 FROM sheet_links WHERE form_id = ?').get(formId)) return;
  db.prepare('INSERT OR IGNORE INTO sheet_queue (form_id, submission_id, next_at) VALUES (?,?,?)').run(formId, submissionId, now());
  kick();
}

// ---------- background delivery ----------
let running = false, timer = null;
export function kick() { if (!timer) timer = setTimeout(() => { timer = null; flush(); }, 300); }

async function flush() {
  if (running || !loadCreds()) return;
  running = true;
  try {
    for (const { form_id } of db.prepare('SELECT DISTINCT form_id FROM sheet_queue WHERE next_at <= ?').all(now())) await flushForm(form_id);
  } catch (e) { console.error('Sheets sync error', e); }
  finally { running = false; }
}

async function flushForm(formId) {
  const link = db.prepare('SELECT * FROM sheet_links WHERE form_id = ?').get(formId);
  const form = db.prepare('SELECT * FROM forms WHERE id = ?').get(formId);
  if (!link || !form) { db.prepare('DELETE FROM sheet_queue WHERE form_id = ?').run(formId); return; }
  db.prepare('DELETE FROM sheet_queue WHERE form_id = ? AND submission_id NOT IN (SELECT id FROM submissions)').run(formId);
  const items = db.prepare(`SELECT q.id AS qid, q.attempts, s.id, s.answers, s.created_at FROM sheet_queue q
    JOIN submissions s ON s.id = q.submission_id WHERE q.form_id = ? AND q.next_at <= ? ORDER BY s.created_at, s.id LIMIT ${BATCH}`).all(formId, now());
  if (!items.length) return;

  const schema = currentSchema(form);
  let columns = JSON.parse(link.columns);
  const added = schema.fields.map(f => f.id).filter(id => !columns.includes(id));
  const fileNames = new Map(db.prepare('SELECT id, original_name FROM files WHERE form_id = ?').all(formId).map(f => [f.id, f.original_name]));
  const tab = quoteTab(link.sheet_title);
  try {
    if (added.length) { // the form gained questions: extend the header, keep old columns in place
      columns = [...columns, ...added];
      await gapi('PUT', `${valuesPath(link.spreadsheet_id, `${tab}!A1`)}?valueInputOption=RAW`, { values: [headerRow(schema, columns)] });
      db.prepare('UPDATE sheet_links SET columns = ? WHERE form_id = ?').run(JSON.stringify(columns), formId);
    }
    const values = items.map(s => {
      const a = JSON.parse(s.answers);
      return [s.created_at.replace('T', ' ').slice(0, 19), s.id, ...columns.map(id => cellValue(a[id], fileNames))];
    });
    // RAW: values are stored exactly as typed, so "=formula" answers can't execute in the sheet.
    await gapi('POST', `${valuesPath(link.spreadsheet_id, `${tab}!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values });
    const del = db.prepare('DELETE FROM sheet_queue WHERE id = ?');
    db.exec('BEGIN'); for (const i of items) del.run(i.qid); db.exec('COMMIT');
    db.prepare('UPDATE sheet_links SET last_synced_at = ?, last_error = NULL, last_error_at = NULL WHERE form_id = ?').run(now(), formId);
    if (items.length === BATCH) kick();
  } catch (e) {
    const msg = friendly(e).message;
    const upd = db.prepare('UPDATE sheet_queue SET attempts = attempts + 1, next_at = ? WHERE id = ?');
    for (const i of items) upd.run(new Date(Date.now() + Math.min(3600, RETRY_BASE_S * 2 ** i.attempts) * 1000).toISOString(), i.qid);
    db.prepare('UPDATE sheet_links SET last_error = ?, last_error_at = ? WHERE form_id = ?').run(msg, now(), formId);
    console.error(`Sheets sync failed for ${formId} (${items.length} rows, will retry): ${msg}`);
  }
}

setInterval(flush, POLL_MS).unref();
setTimeout(flush, 2000).unref(); // deliver anything left from before a restart
