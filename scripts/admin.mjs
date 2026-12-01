#!/usr/bin/env node
// FormChat admin CLI for the beta server.
//   node scripts/admin.mjs add-user --email a@b.com --name "Asha" [--role editor] [--workspace ws_…]
//   node scripts/admin.mjs reset-password --email a@b.com
//   node scripts/admin.mjs remove-user --email a@b.com      (removes access; keeps audit history)
//   node scripts/admin.mjs list-users
//   node scripts/admin.mjs backup [--keep 14]
// On the server use the wrapper: sudo formchat-admin <command> …  (reads /etc/formchat.env)
import { parseArgs } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, newId, now, sha256, hashPassword } from '../src/db.js';
import { DATA_DIR } from '../src/config.js';

const [cmd, ...rest] = process.argv.slice(2);
const { values: opt } = parseArgs({
  args: rest,
  options: { email: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' }, workspace: { type: 'string' }, keep: { type: 'string' } },
});

const die = msg => { console.error(`Error: ${msg}`); process.exit(1); };
const needEmail = () => {
  const email = String(opt.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) die('--email is required and must be a valid email');
  return email;
};
const newPassword = () => crypto.randomBytes(12).toString('base64url');
const newApiKey = () => `fc_${crypto.randomBytes(24).toString('base64url')}`;

function defaultWorkspace() {
  const all = db.prepare('SELECT id, name FROM workspaces ORDER BY created_at').all();
  if (!all.length) die('No workspace yet. Start the server once so it creates the default workspace.');
  if (all.length > 1 && !opt.workspace) die(`Several workspaces exist; pass --workspace. Options: ${all.map(w => `${w.id} (${w.name})`).join(', ')}`);
  return opt.workspace ? all.find(w => w.id === opt.workspace) ?? die(`Unknown workspace ${opt.workspace}`) : all[0];
}

const commands = {
  'add-user'() {
    const email = needEmail();
    const role = opt.role || 'editor';
    if (!['owner', 'editor', 'viewer'].includes(role)) die('--role must be owner, editor or viewer');
    const ws = defaultWorkspace();
    if (db.prepare('SELECT 1 FROM users WHERE lower(email) = ?').get(email)) die(`${email} already exists. Use reset-password, or remove-user first.`);
    const userId = newId('usr'), password = newPassword(), key = newApiKey();
    db.exec('BEGIN');
    try {
      db.prepare('INSERT INTO users (id, email, name, created_at, password_hash) VALUES (?,?,?,?,?)')
        .run(userId, email, opt.name || email.split('@')[0], now(), hashPassword(password));
      db.prepare('INSERT INTO memberships VALUES (?,?,?)').run(userId, ws.id, role);
      db.prepare('INSERT INTO api_keys (id, workspace_id, user_id, name, hashed_secret, created_at) VALUES (?,?,?,?,?,?)')
        .run(newId('key'), ws.id, userId, 'dashboard key', sha256(key), now());
      db.prepare('INSERT INTO audit_log (workspace_id, actor, action, target, details, at) VALUES (?,?,?,?,?,?)')
        .run(ws.id, 'admin-cli', 'user.add', userId, JSON.stringify({ email, role }), now());
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    console.log(`Added ${email} as ${role} in "${ws.name}".
Send these to the tester privately; they are shown only once:
  Sign-in (Claude/ChatGPT connector): ${email} / ${password}
  Dashboard API key:                  ${key}`);
  },

  'reset-password'() {
    const email = needEmail();
    const user = db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(email) ?? die(`No user ${email}`);
    const password = newPassword();
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), user.id);
    console.log(`New password for ${email} (shown once): ${password}`);
  },

  'remove-user'() {
    const email = needEmail();
    const user = db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(email) ?? die(`No user ${email}`);
    const owners = db.prepare("SELECT workspace_id, COUNT(*) n FROM memberships WHERE role = 'owner' GROUP BY workspace_id").all();
    for (const m of db.prepare("SELECT workspace_id FROM memberships WHERE user_id = ? AND role = 'owner'").all(user.id)) {
      if (owners.find(o => o.workspace_id === m.workspace_id)?.n === 1) die('This is the last owner of a workspace; add another owner first.');
    }
    db.exec('BEGIN');
    db.prepare('DELETE FROM memberships WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM api_keys WHERE user_id = ?').run(user.id);
    db.prepare('UPDATE oauth_tokens SET revoked = 1 WHERE user_id = ?').run(user.id);
    db.prepare('UPDATE users SET password_hash = NULL WHERE id = ?').run(user.id);
    db.exec('COMMIT');
    console.log(`Removed access for ${email}: memberships, API keys and connector tokens revoked. Their forms stay in the workspace.`);
  },

  'list-users'() {
    const rows = db.prepare(`SELECT u.email, u.name, m.role, w.name AS workspace, u.password_hash IS NOT NULL AS can_sign_in,
        (SELECT MAX(last_used_at) FROM api_keys k WHERE k.user_id = u.id) AS key_last_used
      FROM users u LEFT JOIN memberships m ON m.user_id = u.id LEFT JOIN workspaces w ON w.id = m.workspace_id ORDER BY u.created_at`).all();
    console.table(rows.map(r => ({ ...r, can_sign_in: !!r.can_sign_in, role: r.role ?? '(no access)' })));
  },

  backup() {
    const keep = Math.max(1, parseInt(opt.keep || '14', 10));
    const dir = path.join(DATA_DIR, 'backups', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
    fs.mkdirSync(dir, { recursive: true });
    db.exec(`VACUUM INTO '${path.join(dir, 'formchat.db').replace(/'/g, "''")}'`); // consistent copy while the app runs
    fs.cpSync(path.join(DATA_DIR, 'uploads'), path.join(dir, 'uploads'), { recursive: true });
    fs.copyFileSync(path.join(DATA_DIR, '.secret'), path.join(dir, '.secret'));
    const all = fs.readdirSync(path.join(DATA_DIR, 'backups')).sort();
    for (const old of all.slice(0, Math.max(0, all.length - keep))) fs.rmSync(path.join(DATA_DIR, 'backups', old), { recursive: true, force: true });
    console.log(`Backup written to ${dir} (keeping the last ${keep}).`);
  },
};

if (!commands[cmd]) {
  console.log('Usage: admin.mjs <add-user|reset-password|remove-user|list-users|backup> [options]\nSee the comment at the top of scripts/admin.mjs.');
  process.exit(cmd ? 1 : 0);
}
commands[cmd]();
