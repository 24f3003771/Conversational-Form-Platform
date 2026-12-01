// End-to-end check through the real MCP server: create -> update -> publish ->
// respondent submits (with file) -> query -> summarize -> export -> archive.
// Needs the API running (npm start) and FORMCHAT_API_KEY (read from data/dev-credentials.txt if unset).
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const API = process.env.FORMCHAT_API_URL || 'http://localhost:4000';
const KEY = process.env.FORMCHAT_API_KEY || fs.readFileSync('data/dev-credentials.txt', 'utf8').match(/FORMCHAT_API_KEY=(\S+)/)[1];
const assert = (c, m) => { if (!c) throw new Error('FAIL: ' + m); console.log('ok  -', m); };

const HTTP = process.argv.includes('--http');
const client = new Client({ name: 'smoke', version: '1.0.0' });
await client.connect(HTTP
  ? new StreamableHTTPClientTransport(new URL(`${API}/mcp`), { requestInit: { headers: { authorization: `Bearer ${KEY}` } } })
  : new StdioClientTransport({ command: process.execPath, args: ['mcp/server.js'], env: { ...process.env, FORMCHAT_API_KEY: KEY, FORMCHAT_API_URL: API } }));
console.log(`transport: ${HTTP ? 'streamable HTTP' : 'stdio'}`);
if (HTTP) {
  const noKey = await fetch(`${API}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert(noKey.status === 401 && noKey.headers.get('www-authenticate'), 'HTTP MCP rejects requests without a key');
}
const tool = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  let data;
  try { data = JSON.parse(r.content[0].text); } catch { data = { message: r.content[0].text }; } // MCP-layer validation error
  return { ...data, _isError: !!r.isError };
};

const { tools } = await client.listTools();
assert(tools.length === 10, `MCP exposes 10 tools (${tools.map(t => t.name).join(', ')})`);

const bad = await tool('create_form', { title: 'X', fields: [{ id: 'a', type: 'signature', label: 'Sign' }] });
assert(bad._isError, 'unknown field type rejected by MCP layer');
const badApi = await fetch(`${API}/api/v1/forms`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'X', fields: [{ id: 'a', type: 'signature', label: 'S' }] }) });
assert(badApi.status === 422 && (await badApi.json()).code === 'invalid_schema', 'unknown field type rejected by API');

const t0 = Date.now();
const form = await tool('create_form', {
  title: 'Sales Executive Application', description: 'Apply for the Sales Executive role.',
  fields: [
    { id: 'full_name', type: 'short_text', label: 'Full name', required: true },
    { id: 'email', type: 'email', label: 'Email', required: true },
    { id: 'phone', type: 'phone', label: 'Phone', required: true },
    { id: 'experience', type: 'number', label: 'Years of experience', min: 0, max: 50 },
    { id: 'role_type', type: 'radio', label: 'Preferred role', options: ['Field', 'Inside sales'] },
    { id: 'resume', type: 'file', label: 'Resume', accept: ['pdf', 'docx'], max_mb: 10, required: true },
  ],
  settings: { close_after: 200, confirmation_message: 'Thanks for applying!' },
});
assert(form.status === 'draft' && form.preview_url && !form.public_url, `draft created in ${Date.now() - t0} ms`);

const upd = await tool('update_form', { form_id: form.id, operations: [
  { op: 'update_field', id: 'phone', changes: { required: false } },
  { op: 'add_field', after: 'email', field: { id: 'linkedin', type: 'short_text', label: 'LinkedIn URL' } },
] });
assert(upd.version === 2 && upd.schema.fields[2].id === 'linkedin' && !upd.schema.fields[3].required, 'update_form made v2');

const preview = await fetch(form.preview_url);
assert(preview.status === 200 && (await preview.text()).includes('Preview'), 'preview link renders draft');
assert((await fetch(`${API}/f/${form.preview_url.split('/f/')[1].split('?')[0]}`)).status === 404, 'draft hidden without preview token');

const pub = await tool('publish_form', { form_id: form.id });
assert(pub.status === 'published' && pub.public_url, 'published: ' + pub.public_url);
const slug = pub.public_url.split('/f/')[1];
const page = await fetch(pub.public_url);
assert(page.status === 200 && (await page.text()).includes('Years of experience'), 'public page renders');

// Respondent: upload a file then submit.
const up = await fetch(`${API}/api/v1/public/uploads?slug=${slug}&field=resume`, { method: 'POST', headers: { 'content-type': 'application/pdf', 'x-filename': 'cv.pdf' }, body: Buffer.from('%PDF-1.4 test') });
const upJ = await up.json();
assert(up.status === 201, 'file uploaded');
const badType = await fetch(`${API}/api/v1/public/uploads?slug=${slug}&field=resume`, { method: 'POST', headers: { 'x-filename': 'x.exe' }, body: Buffer.from('MZ') });
assert(badType.status === 415, 'disallowed file type rejected');

const submit = (answers, extra = {}) => fetch(`${API}/api/v1/public/forms/${slug}/submit`, { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify({ answers }) });
const invalid = await submit({ full_name: 'A', email: 'nope' });
const invalidJ = await invalid.json();
assert(invalid.status === 422 && invalidJ.details.email && invalidJ.details.resume, 'invalid answers rejected with field errors');

const people = [['Asha Rao', 7, 'Field'], ['Vikram Singh', 2, 'Inside sales'], ['Meera Iyer', 5, 'Field']];
let first;
for (const [i, [name, exp, role]] of people.entries()) {
  let file = upJ.file_id;
  if (i) file = (await (await fetch(`${API}/api/v1/public/uploads?slug=${slug}&field=resume`, { method: 'POST', headers: { 'x-filename': 'cv.pdf' }, body: Buffer.from('%PDF-1.4') })).json()).file_id;
  const r = await submit({ full_name: name, email: `${name.split(' ')[0].toLowerCase()}@example.com`, experience: exp, role_type: role, resume: [file] }, { 'idempotency-key': `k${i}` });
  if (!i) first = await r.json(); else await r.json();
  assert(r.status === 201, `submitted ${name}`);
}
const replay = await submit({}, { 'idempotency-key': 'k0' });
assert((await replay.json()).submission_id === first.submission_id, 'idempotent submit replays same response');

const q = await tool('query_submissions', { form_id: form.id, filters: [{ field: 'experience', op: 'gte', value: 5 }] });
assert(q.total === 2 && q.items.every(i => i.answers.experience >= 5), '5+ years filter returns 2');

const s = await tool('summarize_submissions', { form_id: form.id });
const role = s.fields.find(f => f.id === 'role_type');
assert(s.total === 3 && s.fields.find(f => f.id === 'experience').avg === 4.67 && role.options[0].count === 2, 'summary aggregates correct');

const ex = await tool('export_submissions', { form_id: form.id });
const csv = await (await fetch(ex.url)).text();
assert(csv.split('\r\n').filter(Boolean).length === 4 && csv.includes('cv.pdf'), 'CSV export link works');

const noConfirm = await tool('delete_form', { form_id: form.id });
assert(noConfirm._isError, 'delete_form refuses without confirmation flag');
const del = await tool('delete_form', { form_id: form.id, confirmed_by_user: true });
assert(del.status === 'archived', 'form archived');
assert((await fetch(pub.public_url)).status === 404, 'archived form no longer public');

const unauth = await fetch(`${API}/api/v1/forms`, { headers: { authorization: 'Bearer wrong' } });
assert(unauth.status === 401, 'bad API key rejected');

await client.close();
console.log('\nAll smoke checks passed.');
