// FormChat MCP tools: the AI's only door into the platform. Every tool is a thin
// wrapper over the REST API, so validation and permissions can never be bypassed.
// Shared by the stdio entry (mcp/server.js) and the HTTP endpoint (/mcp).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fieldShape, settingsShape, FIELD_TYPES } from '../src/schema.js';

const Field = z.object(fieldShape);
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const formId = z.string().describe('Form id, e.g. frm_…');

const Op = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_field'), field: Field, after: z.string().optional().describe('Insert after this field id; default end') }),
  z.object({ op: z.literal('remove_field'), id: z.string() }),
  z.object({ op: z.literal('update_field'), id: z.string(), changes: z.object(fieldShape).partial().describe('Properties to change; set a property to null to remove it') }),
  z.object({ op: z.literal('move_field'), id: z.string(), to_index: z.number().int().min(0) }),
  z.object({ op: z.literal('update_settings'), settings: z.object(settingsShape).partial() }),
  z.object({ op: z.literal('set_title'), title: z.string() }),
  z.object({ op: z.literal('set_description'), description: z.string() }),
]);

export function buildServer({ apiUrl, apiKey }) {
const API_URL = apiUrl.replace(/\/$/, '');

async function call(method, path, body) {
  const res = await fetch(`${API_URL}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${apiKey}`, 'x-client': 'mcp', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
  if (!res.ok) throw Object.assign(new Error(data.message), { data });
  return data;
}

const run = fn => async args => {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await fn(args)) }] };
  } catch (e) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify(e.data ?? { message: e.message }) }] };
  }
};

const server = new McpServer({ name: 'formchat', version: '0.1.0' }, {
  instructions: [
    'FormChat creates hosted forms and analyzes their responses.',
    'Workflow: create_form (draft) -> show the user the field summary and preview_url -> update_form for changes -> publish_form only when the user agrees -> share public_url.',
    'For analysis prefer summarize_submissions (server-side aggregates) over paging raw rows; query_submissions returns at most 100 rows per call.',
    'Never call delete_form without the user explicitly confirming in chat.',
    'To save responses to Google Sheets: ask the user for a new empty Google Sheet shared (Editor) with sheet.service_account_email from get_form, then call connect_sheet.',
  ].join(' '),
});

server.registerTool('create_form', {
  title: 'Create form',
  description: `Create a DRAFT form. Either pass template_id (see list_templates) or title + fields. Field types: ${FIELD_TYPES.join(', ')}. `
    + 'Field ids are snake_case and unique. dropdown/radio need options; checkbox with options is multi-select, without options it is a single consent box; '
    + 'rating uses max as scale (default 5); file uses accept (extensions) and max_mb. Returns ids, a field summary and preview_url. The form is not public until publish_form.',
  inputSchema: {
    title: z.string().optional(),
    description: z.string().optional(),
    fields: z.array(Field).optional(),
    settings: z.object(settingsShape).optional(),
    template_id: z.string().optional().describe('Start from a starter template; title/description override it'),
  },
  annotations: WRITE,
}, run(a => call('POST', '/forms', a.template_id
  ? { template: a.template_id, title: a.title, description: a.description }
  : { title: a.title, description: a.description, fields: a.fields, settings: a.settings })));

server.registerTool('get_form', {
  title: 'Get form', description: 'Return a form\'s full schema, status, version, response count and links.',
  inputSchema: { form_id: formId }, annotations: READ,
}, run(a => call('GET', `/forms/${encodeURIComponent(a.form_id)}`)));

server.registerTool('list_forms', {
  title: 'List forms', description: 'List forms in the workspace with status and response counts (archived hidden unless status=archived).',
  inputSchema: { status: z.enum(['draft', 'published', 'closed', 'archived']).optional() }, annotations: READ,
}, run(a => call('GET', `/forms${a.status ? `?status=${a.status}` : ''}`)));

server.registerTool('update_form', {
  title: 'Update form',
  description: 'Apply edit operations (add/remove/update/move fields, settings, title, description). Creates a new version; old responses are kept. Returns the full updated schema.',
  inputSchema: { form_id: formId, operations: z.array(Op).min(1) }, annotations: WRITE,
}, run(a => call('PATCH', `/forms/${encodeURIComponent(a.form_id)}`, { operations: a.operations })));

server.registerTool('publish_form', {
  title: 'Publish or close form',
  description: 'action=publish makes the form public and returns public_url; action=close stops accepting responses.',
  inputSchema: { form_id: formId, action: z.enum(['publish', 'close']).default('publish') }, annotations: WRITE,
}, run(a => call('POST', `/forms/${encodeURIComponent(a.form_id)}/${a.action ?? 'publish'}`)));

server.registerTool('list_templates', {
  title: 'List templates', description: 'List starter templates (id, name, fields). Use a template id with create_form.',
  inputSchema: {}, annotations: READ,
}, run(async () => ({ items: (await call('GET', '/templates')).items.map(({ id, name, fields }) => ({ id, name, fields })) })));

server.registerTool('query_submissions', {
  title: 'Query submissions',
  description: 'Filter, count and page through responses (max 100 per call). Returns total matching, items and next_cursor. '
    + 'Filters are ANDed: {field, op, value} with op one of eq, neq, gt, gte, lt, lte, contains, in, exists. Answers are keyed by field id.',
  inputSchema: {
    form_id: formId,
    filters: z.array(z.object({
      field: z.string(),
      op: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'in', 'exists']),
      value: z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]).optional(),
    })).optional(),
    since: z.string().optional().describe('ISO date/time, inclusive'),
    until: z.string().optional().describe('ISO date/time, exclusive'),
    search: z.string().optional().describe('Free-text search across all answers'),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
  },
  annotations: READ,
}, run(a => {
  const q = new URLSearchParams();
  for (const k of ['since', 'until', 'search', 'limit', 'cursor']) if (a[k] != null) q.set(k, String(a[k]));
  if (a.filters?.length) q.set('filters', JSON.stringify(a.filters));
  return call('GET', `/forms/${encodeURIComponent(a.form_id)}/submissions?${q}`);
}));

server.registerTool('summarize_submissions', {
  title: 'Summarize submissions',
  description: 'Per-field aggregates computed on the server: answered counts, averages/min/max, option counts and shares, rating distribution, date range, recent text samples, responses per day. Optional since/until.',
  inputSchema: { form_id: formId, since: z.string().optional(), until: z.string().optional() }, annotations: READ,
}, run(a => {
  const q = new URLSearchParams();
  if (a.since) q.set('since', a.since);
  if (a.until) q.set('until', a.until);
  return call('GET', `/forms/${encodeURIComponent(a.form_id)}/submissions/summary?${q}`);
}));

server.registerTool('export_submissions', {
  title: 'Export submissions as CSV', description: 'Generate a CSV of all responses and return a download link valid for 15 minutes.',
  inputSchema: { form_id: formId }, annotations: READ,
}, run(a => call('POST', `/forms/${encodeURIComponent(a.form_id)}/submissions/export-link`)));

server.registerTool('connect_sheet', {
  title: 'Save responses to Google Sheets',
  description: 'Link a Google Sheet to a form: every new response is then added to the sheet as a row automatically (existing responses are copied too when backfill is true). '
    + 'Before calling, the user must (1) create a new, empty Google Sheet and (2) share it as Editor with the FormChat service account email '
    + '(get_form returns it as sheet.service_account_email). If sharing is missing, this tool returns an error naming the email; relay it to the user.',
  inputSchema: {
    form_id: formId,
    sheet_url: z.string().describe('Link to the Google Sheet (docs.google.com/spreadsheets/d/…). A #gid=… part selects a specific tab.'),
    backfill: z.boolean().default(true).describe('Also copy responses that already exist'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
}, run(a => call('PUT', `/forms/${encodeURIComponent(a.form_id)}/sheet`, { url: a.sheet_url, backfill: a.backfill ?? true })));

server.registerTool('disconnect_sheet', {
  title: 'Stop saving to Google Sheets',
  description: 'Unlink the Google Sheet from a form. New responses stop being copied; rows already in the sheet stay there.',
  inputSchema: { form_id: formId }, annotations: WRITE,
}, run(a => call('DELETE', `/forms/${encodeURIComponent(a.form_id)}/sheet`)));

server.registerTool('delete_form', {
  title: 'Archive form',
  description: 'Archive (soft delete) a form: it stops accepting responses and is hidden from lists. ONLY call after the user explicitly confirms in chat.',
  inputSchema: { form_id: formId, confirmed_by_user: z.literal(true).describe('Must be true, meaning the user explicitly confirmed') },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
}, run(a => call('DELETE', `/forms/${encodeURIComponent(a.form_id)}`)));

return server;
}
