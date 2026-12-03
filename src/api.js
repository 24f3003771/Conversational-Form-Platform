// Private REST API (/api/v1). All business rules live here; the dashboard and the
// MCP server are thin clients. Every query is scoped to the caller's workspace.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { db, newId, now, hmac, audit } from './db.js';
import { resolveBearer, bearerFrom } from './auth.js';
import { parseForm, applyOperations } from './schema.js';
import { ApiError } from './errors.js';
import { TEMPLATES } from './templates.js';
import { sheetsConfig, sheetStatus, connectSheet, disconnectSheet } from './sheets.js';
import { currentSchema, formView, enforceAutoClose, rateLimited } from './forms.js';
import { BASE_URL, DATA_DIR, MAX_PAGE } from './config.js';

const ROLE_RANK = { viewer: 1, editor: 2, owner: 3 };

export function authenticate(req, _res, next) {
  const token = bearerFrom(req);
  if (!token) throw new ApiError(401, 'unauthorized', 'Missing credentials (Authorization: Bearer <API key or OAuth token>)');
  const p = resolveBearer(token);
  if (!p) throw new ApiError(401, 'unauthorized', 'Invalid or expired credentials');
  if (rateLimited(`key:${p.id}`, 600, 60_000)) throw new ApiError(429, 'rate_limited', 'Too many requests for these credentials');
  req.auth = { ...p, client: p.kind === 'oauth' || req.get('x-client') === 'mcp' ? 'mcp' : 'dashboard' };
  next();
}

const need = role => (req, _res, next) =>
  ROLE_RANK[req.auth.role] >= ROLE_RANK[role] ? next() : next(new ApiError(403, 'forbidden', `Requires ${role} role`));

// Idempotency-Key support for create and submit.
export const idempotent = name => (req, res, next) => {
  const key = req.get('idempotency-key');
  if (!key) return next();
  const scope = `${name}:${req.auth?.workspace_id ?? req.params.slug}`;
  const hit = db.prepare('SELECT status, response FROM idempotency WHERE scope = ? AND key = ?').get(scope, key);
  if (hit) return res.status(hit.status).json(JSON.parse(hit.response));
  const json = res.json.bind(res);
  res.json = body => {
    if (res.statusCode < 400) db.prepare('INSERT OR IGNORE INTO idempotency VALUES (?,?,?,?,?)').run(scope, key, res.statusCode, JSON.stringify(body), now());
    return json(body);
  };
  next();
};

function loadForm(req) {
  const form = db.prepare('SELECT * FROM forms WHERE id = ? AND workspace_id = ?').get(req.params.id, req.auth.workspace_id);
  if (!form) throw new ApiError(404, 'not_found', 'Form not found');
  return enforceAutoClose(form);
}

const slugify = t => (t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'form')
  + '-' + Math.random().toString(36).slice(2, 8);

function saveVersion(form, schema, auth) {
  const version = form.current_version + 1;
  const t = now();
  db.prepare('INSERT INTO form_versions VALUES (?,?,?,?,?)').run(form.id, version, JSON.stringify(schema), auth.user_id, t);
  db.prepare('UPDATE forms SET title = ?, current_version = ?, settings = ?, updated_at = ? WHERE id = ?')
    .run(schema.title, version, JSON.stringify(schema.settings || {}), t, form.id);
  return db.prepare('SELECT * FROM forms WHERE id = ?').get(form.id);
}

// ---------- Submission querying ----------
const isNum = x => x !== '' && x != null && Number.isFinite(Number(x));
function eq(a, b) {
  if (Array.isArray(a)) return a.some(x => eq(x, b));
  if (isNum(a) && isNum(b)) return Number(a) === Number(b);
  return String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
}
function cmp(a, b) { return isNum(a) && isNum(b) ? Number(a) - Number(b) : String(a).localeCompare(String(b)); }
const MATCHERS = {
  eq, neq: (a, b) => !eq(a, b),
  gt: (a, b) => a != null && cmp(a, b) > 0, gte: (a, b) => a != null && cmp(a, b) >= 0,
  lt: (a, b) => a != null && cmp(a, b) < 0, lte: (a, b) => a != null && cmp(a, b) <= 0,
  contains: (a, b) => String(Array.isArray(a) ? a.join(' ') : a ?? '').toLowerCase().includes(String(b).toLowerCase()),
  in: (a, b) => Array.isArray(b) && b.some(x => eq(a, x)),
  exists: (a, b) => (a != null && a !== '' && !(Array.isArray(a) && !a.length)) === (b !== false),
};

function isoParam(v, name) {
  if (!v) return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new ApiError(400, 'bad_request', `${name} must be a date`);
  return new Date(t).toISOString();
}

function querySubmissions(form, q) {
  let filters = [];
  if (q.filters) {
    try { filters = typeof q.filters === 'string' ? JSON.parse(q.filters) : q.filters; } catch { throw new ApiError(400, 'bad_request', 'filters must be JSON'); }
    if (!Array.isArray(filters)) throw new ApiError(400, 'bad_request', 'filters must be an array');
    for (const f of filters) if (!f || typeof f.field !== 'string' || !MATCHERS[f.op]) throw new ApiError(400, 'bad_request', `Bad filter ${JSON.stringify(f)}; ops: ${Object.keys(MATCHERS).join(', ')}`);
  }
  const since = isoParam(q.since, 'since'), until = isoParam(q.until, 'until');
  const search = q.search ? String(q.search).toLowerCase() : null;
  return db.prepare('SELECT id, form_version, answers, created_at FROM submissions WHERE form_id = ? ORDER BY created_at DESC, id DESC')
    .all(form.id)
    .map(r => ({ id: r.id, submitted_at: r.created_at, form_version: r.form_version, answers: JSON.parse(r.answers) }))
    .filter(r => (!since || r.submitted_at >= since) && (!until || r.submitted_at < until))
    .filter(r => filters.every(f => MATCHERS[f.op](r.answers[f.field], f.value)))
    .filter(r => !search || JSON.stringify(r.answers).toLowerCase().includes(search));
}

function summarize(schema, rows) {
  const fields = schema.fields.map(f => {
    const vals = rows.map(r => r.answers[f.id]).filter(v => v != null && v !== '' && !(Array.isArray(v) && !v.length));
    const out = { id: f.id, label: f.label, type: f.type, answered: vals.length };
    if (['number', 'rating'].includes(f.type) && vals.length) {
      const nums = vals.map(Number);
      Object.assign(out, { avg: +(nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2), min: Math.min(...nums), max: Math.max(...nums) });
      if (f.type === 'rating') out.distribution = Object.fromEntries([...Array(f.max ?? 5)].map((_, i) => [i + 1, nums.filter(n => n === i + 1).length]));
    } else if (f.options || (f.type === 'checkbox' && !f.options)) {
      const opts = f.options || [true];
      out.options = opts.map(o => {
        const count = vals.filter(v => (Array.isArray(v) ? v.includes(o) : v === o)).length;
        return { option: o, count, share: rows.length ? +(count / rows.length).toFixed(3) : 0 };
      });
    } else if (f.type === 'date' && vals.length) {
      const s = [...vals].sort(); Object.assign(out, { earliest: s[0], latest: s.at(-1) });
    } else if (['short_text', 'long_text'].includes(f.type)) {
      out.recent_samples = vals.slice(0, 5).map(v => String(v).slice(0, 300));
    }
    return out;
  });
  const byDay = {};
  for (const r of rows) byDay[r.submitted_at.slice(0, 10)] = (byDay[r.submitted_at.slice(0, 10)] || 0) + 1;
  return { total: rows.length, first_at: rows.at(-1)?.submitted_at ?? null, last_at: rows[0]?.submitted_at ?? null, per_day: byDay, fields };
}

const csvCell = v => {
  let s = v == null ? '' : Array.isArray(v) ? v.join('; ') : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // block spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function buildCsv(form) {
  const schema = currentSchema(form);
  const rows = querySubmissions(form, {});
  const fileNames = new Map(db.prepare('SELECT id, original_name FROM files WHERE form_id = ?').all(form.id).map(f => [f.id, f.original_name]));
  const cols = schema.fields.map(f => f.id);
  for (const r of rows) for (const k of Object.keys(r.answers)) if (!cols.includes(k)) cols.push(k); // fields removed in later versions
  const labels = Object.fromEntries(schema.fields.map(f => [f.id, f.label]));
  const lines = [['submission_id', 'submitted_at', 'form_version', ...cols.map(c => labels[c] || c)].map(csvCell).join(',')];
  for (const r of rows) {
    const vals = cols.map(c => {
      const v = r.answers[c];
      return Array.isArray(v) && v.every(x => fileNames.has(x)) ? v.map(x => fileNames.get(x)) : v;
    });
    lines.push([r.id, r.submitted_at, r.form_version, ...vals].map(csvCell).join(','));
  }
  return '﻿' + lines.join('\r\n') + '\r\n';
}

export const exportToken = (form, ttlMs = 15 * 60_000) => {
  const payload = Buffer.from(JSON.stringify({ f: form.id, exp: Date.now() + ttlMs })).toString('base64url');
  return `${payload}.${hmac(`export:${payload}`)}`;
};

// ---------- Routes ----------
export const api = express.Router();
api.use(express.json({ limit: '1mb' }));
api.use(authenticate);

api.post('/forms', need('editor'), idempotent('create_form'), (req, res) => {
  const body = req.body || {};
  let input = body.schema ?? body;
  if (body.template) {
    const t = TEMPLATES[body.template];
    if (!t) throw new ApiError(404, 'not_found', `Unknown template "${body.template}"`);
    input = { ...structuredClone(t.schema), ...(body.title ? { title: body.title } : {}), ...(body.description ? { description: body.description } : {}) };
  } else {
    input = { title: input.title, description: input.description, fields: input.fields, settings: input.settings };
    for (const k of Object.keys(input)) if (input[k] === undefined) delete input[k];
  }
  const schema = parseForm(input);
  const id = newId('frm'), t = now();
  db.prepare('INSERT INTO forms VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, req.auth.workspace_id, schema.title, 'draft', 0,
    slugify(schema.title), JSON.stringify(schema.settings || {}), req.auth.client === 'mcp' ? 'ai' : 'dashboard', t, t);
  const form = saveVersion(db.prepare('SELECT * FROM forms WHERE id = ?').get(id), schema, req.auth);
  audit(req.auth, 'form.create', id, { template: body.template });
  res.status(201).json({ ...formView(form), fields: schema.fields.map(f => `${f.label} (${f.type}${f.required ? ', required' : ''})`) });
});

api.get('/forms', (req, res) => {
  const { status } = req.query;
  const rows = status
    ? db.prepare('SELECT * FROM forms WHERE workspace_id = ? AND status = ? ORDER BY updated_at DESC').all(req.auth.workspace_id, String(status))
    : db.prepare("SELECT * FROM forms WHERE workspace_id = ? AND status != 'archived' ORDER BY updated_at DESC").all(req.auth.workspace_id);
  res.json({ items: rows.map(f => formView(enforceAutoClose(f))) });
});

api.get('/forms/:id', (req, res) => {
  const form = loadForm(req);
  res.json({ ...formView(form, { withSchema: true }), sheet: sheetStatus(form) });
});

// ---------- Google Sheets sync ----------
api.get('/integrations/google', (_req, res) => res.json(sheetsConfig()));
api.get('/forms/:id/sheet', (req, res) => res.json(sheetStatus(loadForm(req))));
api.put('/forms/:id/sheet', need('editor'), async (req, res, next) => {
  try {
    const form = loadForm(req);
    const status = await connectSheet(form, req.body?.url, { backfill: req.body?.backfill !== false });
    audit(req.auth, 'sheet.connect', form.id, { spreadsheet: status.spreadsheet_title, tab: status.sheet_tab, backfilled: status.backfilled });
    res.json(status);
  } catch (e) { next(e); }
});
api.delete('/forms/:id/sheet', need('editor'), (req, res) => {
  const form = loadForm(req);
  disconnectSheet(form);
  audit(req.auth, 'sheet.disconnect', form.id);
  res.json(sheetStatus(form));
});

api.patch('/forms/:id', need('editor'), (req, res) => {
  const form = loadForm(req);
  if (form.status === 'archived') throw new ApiError(409, 'conflict', 'Archived forms cannot be edited');
  let next;
  if (req.body?.schema) next = parseForm(req.body.schema);
  else if (Array.isArray(req.body?.operations) && req.body.operations.length) next = parseForm(applyOperations(currentSchema(form), req.body.operations));
  else throw new ApiError(400, 'bad_request', 'Provide "schema" or a non-empty "operations" array');
  const updated = saveVersion(form, next, req.auth);
  audit(req.auth, 'form.update', form.id, { version: updated.current_version, ops: req.body.operations?.map(o => o.op) });
  res.json(formView(updated, { withSchema: true }));
});

function setStatus(req, res, to, allowedFrom, action) {
  const form = loadForm(req);
  if (form.status === to) return res.json(formView(form));
  if (!allowedFrom.includes(form.status)) throw new ApiError(409, 'conflict', `Cannot ${action} a ${form.status} form`);
  db.prepare('UPDATE forms SET status = ?, updated_at = ? WHERE id = ?').run(to, now(), form.id);
  audit(req.auth, `form.${action}`, form.id);
  res.json(formView({ ...form, status: to }));
}
api.post('/forms/:id/publish', need('editor'), (req, res) => setStatus(req, res, 'published', ['draft', 'closed'], 'publish'));
api.post('/forms/:id/close', need('editor'), (req, res) => setStatus(req, res, 'closed', ['published', 'draft'], 'close'));
api.delete('/forms/:id', need('owner'), (req, res) => setStatus(req, res, 'archived', ['draft', 'published', 'closed'], 'archive'));

api.get('/forms/:id/versions', (req, res) => {
  const form = loadForm(req);
  res.json({ items: db.prepare('SELECT version, created_by, created_at FROM form_versions WHERE form_id = ? ORDER BY version DESC').all(form.id) });
});

api.get('/forms/:id/submissions', (req, res) => {
  const form = loadForm(req);
  const rows = querySubmissions(form, req.query);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), MAX_PAGE);
  const offset = req.query.cursor ? parseInt(Buffer.from(String(req.query.cursor), 'base64url').toString(), 10) || 0 : 0;
  const items = rows.slice(offset, offset + limit);
  const nextCursor = offset + limit < rows.length ? Buffer.from(String(offset + limit)).toString('base64url') : null;
  res.json({ total: rows.length, count: items.length, next_cursor: nextCursor, items });
});

api.get('/forms/:id/submissions/summary', (req, res) => {
  const form = loadForm(req);
  res.json({ form_id: form.id, title: form.title, ...summarize(currentSchema(form), querySubmissions(form, req.query)) });
});

api.get('/forms/:id/submissions/export', (req, res) => {
  const form = loadForm(req);
  audit(req.auth, 'submissions.export', form.id);
  res.type('text/csv').attachment(`${form.slug}.csv`).send(buildCsv(form));
});

api.post('/forms/:id/submissions/export-link', (req, res) => {
  const form = loadForm(req);
  audit(req.auth, 'submissions.export_link', form.id);
  res.json({ url: `${BASE_URL}/api/v1/public/exports/${exportToken(form)}`, expires_in_minutes: 15, rows: querySubmissions(form, {}).length });
});

api.delete('/forms/:id/submissions/:sid', need('owner'), (req, res) => {
  const form = loadForm(req);
  if (!db.prepare('SELECT 1 FROM submissions WHERE id = ? AND form_id = ?').get(req.params.sid, form.id)) throw new ApiError(404, 'not_found', 'Submission not found');
  for (const f of db.prepare('SELECT storage_key FROM files WHERE submission_id = ?').all(req.params.sid)) {
    fs.rmSync(path.join(DATA_DIR, 'uploads', f.storage_key), { force: true });
  }
  db.prepare('DELETE FROM files WHERE submission_id = ?').run(req.params.sid);
  db.prepare('DELETE FROM submissions WHERE id = ?').run(req.params.sid);
  audit(req.auth, 'submission.delete', req.params.sid, { form_id: form.id });
  res.json({ deleted: true });
});

api.get('/files/:id', (req, res) => {
  const f = db.prepare(`SELECT files.* FROM files JOIN forms ON forms.id = files.form_id
    WHERE files.id = ? AND forms.workspace_id = ?`).get(req.params.id, req.auth.workspace_id);
  if (!f) throw new ApiError(404, 'not_found', 'File not found');
  res.type(f.mime_type).attachment(f.original_name).sendFile(path.join(DATA_DIR, 'uploads', f.storage_key));
});

api.get('/templates', (_req, res) => {
  res.json({ items: Object.entries(TEMPLATES).map(([id, t]) => ({ id, name: t.name, fields: t.schema.fields.map(f => `${f.label} (${f.type})`), schema: t.schema })) });
});

api.get('/audit', need('owner'), (req, res) => {
  res.json({ items: db.prepare('SELECT actor, action, target, details, at FROM audit_log WHERE workspace_id = ? ORDER BY id DESC LIMIT 200').all(req.auth.workspace_id) });
});
