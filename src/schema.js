// Form schema: the only thing the AI (or dashboard) produces. Validated strictly;
// unknown field types or keys are rejected. Also validates respondent answers.
import { z } from 'zod';
import { ApiError } from './errors.js';

export const FIELD_TYPES = [
  'short_text', 'long_text', 'email', 'phone', 'number', 'date',
  'dropdown', 'radio', 'checkbox', 'rating', 'file',
];
const CHOICE_TYPES = new Set(['dropdown', 'radio']);
const OPTION_TYPES = new Set(['dropdown', 'radio', 'checkbox']);
const PATTERN_TYPES = new Set(['short_text', 'long_text', 'phone']);
const TEXT_LIMITS = { short_text: 500, long_text: 10000 };

// Plain shapes are exported so the MCP server can advertise the same field contract.
export const fieldShape = {
  id: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'Field id must be lowercase letters, digits or underscores and start with a letter'),
  type: z.enum(FIELD_TYPES),
  label: z.string().min(1).max(300),
  required: z.boolean().optional(),
  placeholder: z.string().max(200).optional(),
  help: z.string().max(1000).optional(),
  min: z.number().optional().describe('Text: min length. Number: min value. Checkbox with options: min selections.'),
  max: z.number().optional().describe('Text: max length. Number: max value. Rating: scale size (2-10, default 5). Checkbox with options: max selections.'),
  pattern: z.string().max(500).optional().describe('JavaScript regex the whole answer must match (text and phone only)'),
  options: z.array(z.string().min(1).max(200)).min(1).max(100).optional().describe('Required for dropdown and radio; on checkbox makes it multi-select'),
  accept: z.array(z.string().regex(/^[a-z0-9]{1,10}$/)).min(1).max(20).optional().describe('File extensions without dot, e.g. ["pdf","docx"]'),
  max_mb: z.number().positive().max(25).optional().describe('Max file size in MB (default 10, max 25)'),
};

export const settingsShape = {
  close_after: z.number().int().positive().optional().describe('Close automatically after N responses'),
  close_at: z.string().datetime({ offset: true }).optional().describe('Close automatically at this ISO date-time'),
  confirmation_message: z.string().max(1000).optional(),
};

export const FieldSchema = z.object(fieldShape).strict().superRefine((f, ctx) => {
  const add = (message, path = []) => ctx.addIssue({ code: 'custom', message, path });
  if (CHOICE_TYPES.has(f.type) && !f.options) add(`${f.type} fields need options`, ['options']);
  if (f.options && !OPTION_TYPES.has(f.type)) add('options are only allowed on dropdown, radio and checkbox', ['options']);
  if (f.options && new Set(f.options).size !== f.options.length) add('options must be unique', ['options']);
  if ((f.accept || f.max_mb != null) && f.type !== 'file') add('accept and max_mb are only allowed on file fields');
  if (f.pattern != null) {
    if (!PATTERN_TYPES.has(f.type)) add('pattern is only allowed on text and phone fields', ['pattern']);
    else { try { new RegExp(f.pattern); } catch { add('pattern is not a valid regular expression', ['pattern']); } }
  }
  if (f.min != null && f.max != null && f.min > f.max) add('min must be less than or equal to max');
  if (f.type === 'rating' && f.max != null && (!Number.isInteger(f.max) || f.max < 2 || f.max > 10)) add('rating max must be an integer from 2 to 10', ['max']);
});

export const SettingsSchema = z.object(settingsShape).strict();

export const FormSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  fields: z.array(FieldSchema).min(1).max(100),
  settings: SettingsSchema.optional(),
}).strict().superRefine((s, ctx) => {
  const seen = new Set();
  s.fields.forEach((f, i) => {
    if (seen.has(f.id)) ctx.addIssue({ code: 'custom', message: `duplicate field id "${f.id}"`, path: ['fields', i, 'id'] });
    seen.add(f.id);
  });
});

export function parseForm(input) {
  const r = FormSchema.safeParse(input);
  if (!r.success) {
    throw new ApiError(422, 'invalid_schema', 'Form schema is invalid',
      r.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
  }
  return r.data;
}

// Edit operations used by update_form (AI) so it never has to resend the whole form.
export function applyOperations(schema, ops) {
  const s = structuredClone(schema);
  const stripNulls = obj => { for (const [k, v] of Object.entries(obj)) if (v === null) delete obj[k]; return obj; };
  ops.forEach((op, i) => {
    const idx = id => {
      const k = s.fields.findIndex(f => f.id === id);
      if (k < 0) throw new ApiError(422, 'invalid_operation', `Operation ${i}: no field with id "${id}"`);
      return k;
    };
    switch (op?.op) {
      case 'add_field': {
        const pos = op.after ? idx(op.after) + 1 : (op.index ?? s.fields.length);
        s.fields.splice(pos, 0, op.field);
        break;
      }
      case 'remove_field': s.fields.splice(idx(op.id), 1); break;
      case 'update_field': {
        const k = idx(op.id);
        s.fields[k] = stripNulls({ ...s.fields[k], ...op.changes });
        break;
      }
      case 'move_field': {
        const [f] = s.fields.splice(idx(op.id), 1);
        s.fields.splice(Math.max(0, Math.min(op.to_index ?? 0, s.fields.length)), 0, f);
        break;
      }
      case 'update_settings': s.settings = stripNulls({ ...(s.settings || {}), ...op.settings }); break;
      case 'set_title': s.title = op.title; break;
      case 'set_description': s.description = op.description; break;
      default: throw new ApiError(422, 'invalid_operation', `Operation ${i}: unknown op "${op?.op}"`);
    }
  });
  return s;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[0-9 ()-]{6,20}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function checkValue(f, v) {
  switch (f.type) {
    case 'short_text': case 'long_text': case 'email': case 'phone': {
      if (typeof v !== 'string') return 'Must be text';
      v = v.trim();
      const limit = TEXT_LIMITS[f.type] ?? 254;
      if (v.length > limit) return `Must be at most ${limit} characters`;
      if (f.type === 'email' && !EMAIL_RE.test(v)) return 'Enter a valid email address';
      if (f.type === 'phone' && !f.pattern && !PHONE_RE.test(v)) return 'Enter a valid phone number';
      if (f.min != null && v.length < f.min) return `Must be at least ${f.min} characters`;
      if (f.max != null && v.length > f.max) return `Must be at most ${f.max} characters`;
      if (f.pattern && !new RegExp(`^(?:${f.pattern})$`).test(v)) return 'Does not match the expected format';
      return { value: v };
    }
    case 'number': {
      const n = typeof v === 'number' ? v : Number(v);
      if (!Number.isFinite(n)) return 'Must be a number';
      if (f.min != null && n < f.min) return `Must be at least ${f.min}`;
      if (f.max != null && n > f.max) return `Must be at most ${f.max}`;
      return { value: n };
    }
    case 'date': {
      if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(v))) return 'Enter a valid date (YYYY-MM-DD)';
      return { value: v };
    }
    case 'dropdown': case 'radio':
      return f.options.includes(v) ? { value: v } : 'Choose one of the listed options';
    case 'checkbox': {
      if (!f.options) return v === true ? { value: true } : 'Must be checked';
      if (!Array.isArray(v) || !v.every(x => f.options.includes(x))) return 'Choose from the listed options';
      const uniq = [...new Set(v)];
      if (f.min != null && uniq.length < f.min) return `Choose at least ${f.min}`;
      if (f.max != null && uniq.length > f.max) return `Choose at most ${f.max}`;
      return { value: uniq };
    }
    case 'rating': {
      const n = Number(v), max = f.max ?? 5;
      return Number.isInteger(n) && n >= 1 && n <= max ? { value: n } : `Choose a rating from 1 to ${max}`;
    }
    case 'file': {
      const ids = Array.isArray(v) ? v : [v];
      if (ids.length > 5 || !ids.every(x => typeof x === 'string' && /^file_[a-z0-9]+$/.test(x))) return 'Invalid file upload';
      return { value: ids };
    }
    default: return 'Unsupported field';
  }
}

export function validateAnswers(schema, raw) {
  const errors = {}, answers = {};
  for (const f of schema.fields) {
    const v = raw?.[f.id];
    const empty = v == null || v === '' || (Array.isArray(v) && v.length === 0) || (f.type === 'checkbox' && !f.options && v === false);
    if (empty) { if (f.required) errors[f.id] = 'This field is required'; continue; }
    const r = checkValue(f, v);
    if (typeof r === 'string') errors[f.id] = r; else answers[f.id] = r.value;
  }
  return { errors, answers };
}
