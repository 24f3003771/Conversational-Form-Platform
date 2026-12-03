// SQLite (node:sqlite) stand-in for PostgreSQL in the Phase 0 prototype.
// Tables mirror the PRD data model; JSON columns hold schemas and answers.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';

fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });
export const db = new DatabaseSync(path.join(DATA_DIR, 'formchat.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, branding TEXT NOT NULL DEFAULT '{}',
  data_region TEXT NOT NULL DEFAULT 'ap-south-1', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT, auth_provider TEXT NOT NULL DEFAULT 'email', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memberships (
  user_id TEXT NOT NULL REFERENCES users(id), workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  role TEXT NOT NULL CHECK (role IN ('owner','editor','viewer')), PRIMARY KEY (user_id, workspace_id));
CREATE TABLE IF NOT EXISTS forms (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','published','closed','archived')),
  current_version INTEGER NOT NULL, slug TEXT NOT NULL UNIQUE, settings TEXT NOT NULL DEFAULT '{}',
  source TEXT NOT NULL CHECK (source IN ('ai','dashboard')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS forms_ws ON forms(workspace_id, status);
CREATE TABLE IF NOT EXISTS form_versions (
  form_id TEXT NOT NULL REFERENCES forms(id), version INTEGER NOT NULL, schema TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (form_id, version));
CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY, form_id TEXT NOT NULL REFERENCES forms(id), form_version INTEGER NOT NULL,
  answers TEXT NOT NULL, metadata TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS subs_form ON submissions(form_id, created_at);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY, form_id TEXT NOT NULL REFERENCES forms(id), submission_id TEXT REFERENCES submissions(id),
  field_id TEXT NOT NULL, storage_key TEXT NOT NULL, original_name TEXT NOT NULL, size INTEGER NOT NULL,
  mime_type TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT '["*"]', hashed_secret TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, last_used_at TEXT);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
  target TEXT NOT NULL, details TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY, client_name TEXT NOT NULL, redirect_uris TEXT NOT NULL, secret_hash TEXT,
  token_endpoint_auth_method TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, scope TEXT NOT NULL, resource TEXT NOT NULL,
  expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('access','refresh')), client_id TEXT NOT NULL,
  user_id TEXT NOT NULL, workspace_id TEXT NOT NULL, scope TEXT NOT NULL, resource TEXT NOT NULL,
  expires_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sheet_links (
  form_id TEXT PRIMARY KEY REFERENCES forms(id), spreadsheet_id TEXT NOT NULL, spreadsheet_title TEXT,
  sheet_title TEXT NOT NULL, columns TEXT NOT NULL, created_at TEXT NOT NULL,
  last_synced_at TEXT, last_error TEXT, last_error_at TEXT);
CREATE TABLE IF NOT EXISTS sheet_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT, form_id TEXT NOT NULL, submission_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, UNIQUE (form_id, submission_id));
CREATE TABLE IF NOT EXISTS idempotency (
  scope TEXT NOT NULL, key TEXT NOT NULL, status INTEGER NOT NULL, response TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (scope, key));
`);

if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'password_hash')) {
  db.exec('ALTER TABLE users ADD COLUMN password_hash TEXT');
}

export const now = () => new Date().toISOString();

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('base64url')}$${crypto.scryptSync(pw, salt, 64).toString('base64url')}`;
}
export function verifyPassword(pw, stored) {
  if (!stored) { crypto.scryptSync(String(pw), 'timing-pad', 64); return false; }
  const [, salt, hash] = stored.split('$');
  const a = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64url'), 64), b = Buffer.from(hash, 'base64url');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
export const newId = prefix => `${prefix}_${crypto.randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '')}${Date.now().toString(36)}`;
export const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

// Server secret for signed links (preview, export) and IP hashing.
const secretFile = path.join(DATA_DIR, '.secret');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
export const SECRET = process.env.FORMCHAT_SECRET || fs.readFileSync(secretFile, 'utf8').trim();
export const hmac = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');

export function audit(auth, action, target, details) {
  db.prepare('INSERT INTO audit_log (workspace_id, actor, action, target, details, at) VALUES (?,?,?,?,?,?)')
    .run(auth.workspace_id, `${auth.user_id} via ${auth.client}`, action, target, details ? JSON.stringify(details) : null, now());
}

// The seeded owner signs in on the OAuth consent page; give it a password once.
function ensureOwnerPassword() {
  const owner = db.prepare("SELECT id, email FROM users WHERE email = 'owner@example.local' AND password_hash IS NULL").get();
  if (!owner) return;
  const pw = crypto.randomBytes(12).toString('base64url');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(pw), owner.id);
  fs.appendFileSync(path.join(DATA_DIR, 'dev-credentials.txt'), `OWNER_EMAIL=${owner.email}\nOWNER_PASSWORD=${pw}\n`, { mode: 0o600 });
}

// First boot: one workspace, one owner, one API key for the MCP connector / dashboard.
export function seed() {
  const file = seedWorkspace();
  ensureOwnerPassword();
  return file;
}

function seedWorkspace() {
  if (db.prepare('SELECT 1 FROM workspaces LIMIT 1').get()) return null;
  const ws = newId('ws'), user = newId('usr'), key = `fc_${crypto.randomBytes(24).toString('base64url')}`;
  db.prepare('INSERT INTO workspaces (id, name, branding, created_at) VALUES (?,?,?,?)')
    .run(ws, 'Default workspace', JSON.stringify({ color: '#4f46e5', logo_url: null, font: 'system-ui' }), now());
  db.prepare('INSERT INTO users (id, email, name, created_at) VALUES (?,?,?,?)').run(user, 'owner@example.local', 'Workspace owner', now());
  db.prepare('INSERT INTO memberships VALUES (?,?,?)').run(user, ws, 'owner');
  db.prepare('INSERT INTO api_keys (id, workspace_id, user_id, name, hashed_secret, created_at) VALUES (?,?,?,?,?,?)')
    .run(newId('key'), ws, user, 'dev key', sha256(key), now());
  const file = path.join(DATA_DIR, 'dev-credentials.txt');
  fs.writeFileSync(file, `FORMCHAT_API_KEY=${key}\n`, { mode: 0o600 });
  return file;
}
