// Public, unauthenticated surface: form page, schema, submit, uploads, signed export links.
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, newId, now, sha256, hmac, SECRET } from './db.js';
import { validateAnswers } from './schema.js';
import { ApiError } from './errors.js';
import { currentSchema, enforceAutoClose, previewToken, rateLimited } from './forms.js';
import { idempotent, buildCsv } from './api.js';
import { enqueueSubmission } from './sheets.js';
import { DATA_DIR } from './config.js';

const MIME_BY_EXT = {
  pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', txt: 'text/plain', csv: 'text/csv',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const DEFAULT_ACCEPT = ['pdf', 'docx', 'doc', 'png', 'jpg', 'jpeg', 'txt'];

function formBySlug(slug) {
  const form = db.prepare('SELECT * FROM forms WHERE slug = ?').get(slug);
  return form ? enforceAutoClose(form) : null;
}
const clientIp = req => req.ip || req.socket.remoteAddress || 'unknown';
const ipHash = req => sha256(`${SECRET}:${clientIp(req)}`).slice(0, 32);
const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const pub = express.Router();

pub.get('/forms/:slug', (req, res) => {
  const form = formBySlug(req.params.slug);
  if (!form || form.status !== 'published') throw new ApiError(404, 'not_found', 'Form not found or not accepting responses');
  const s = currentSchema(form);
  res.json({ title: s.title, description: s.description, fields: s.fields, version: form.current_version });
});

pub.post('/forms/:slug/submit', express.json({ limit: '256kb' }), idempotent('submit'), (req, res) => {
  const form = formBySlug(req.params.slug);
  if (!form || form.status === 'archived' || form.status === 'draft') throw new ApiError(404, 'not_found', 'Form not found');
  if (form.status !== 'published') throw new ApiError(410, 'form_closed', 'This form is no longer accepting responses');
  const ip = ipHash(req);
  if (rateLimited(`submit:${ip}`, 20, 60_000) || rateLimited(`submit-form:${form.id}`, 3000, 60_000)) {
    throw new ApiError(429, 'rate_limited', 'Too many submissions, please wait a minute');
  }
  const body = req.body || {};
  const settings = JSON.parse(form.settings || '{}');
  const confirmation = settings.confirmation_message || 'Thanks! Your response has been recorded.';
  if (body._hp) return res.status(201).json({ ok: true, confirmation_message: confirmation }); // honeypot: silently drop bots

  const schema = currentSchema(form);
  const { errors, answers } = validateAnswers(schema, body.answers);
  // File answers must reference unattached uploads made for this form + field.
  const fileStmt = db.prepare('SELECT id FROM files WHERE id = ? AND form_id = ? AND field_id = ? AND submission_id IS NULL');
  for (const f of schema.fields.filter(x => x.type === 'file' && answers[x.id])) {
    if (!answers[f.id].every(fid => fileStmt.get(fid, form.id, f.id))) errors[f.id] = 'Uploaded file not found, please upload again';
  }
  if (Object.keys(errors).length) throw new ApiError(422, 'invalid_answers', 'Please fix the highlighted fields', errors);

  const id = newId('sub');
  const metadata = {
    ip_hash: ip,
    user_agent: String(req.get('user-agent') || '').slice(0, 300),
    duration_ms: Number.isFinite(body.duration_ms) ? Math.round(body.duration_ms) : null,
  };
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO submissions VALUES (?,?,?,?,?,?)').run(id, form.id, form.current_version, JSON.stringify(answers), JSON.stringify(metadata), now());
    for (const f of schema.fields.filter(x => x.type === 'file' && answers[x.id])) {
      for (const fid of answers[f.id]) db.prepare('UPDATE files SET submission_id = ? WHERE id = ?').run(id, fid);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  enforceAutoClose(form);
  enqueueSubmission(form.id, id); // Google Sheets copy, if this form is linked
  // P1: enqueue creator email / webhooks here (queue + worker).
  res.status(201).json({ ok: true, submission_id: id, confirmation_message: confirmation });
});

// Upload one file for a file field; returns an id to put in the answers.
pub.post('/uploads', express.raw({ type: () => true, limit: '26mb' }), (req, res) => {
  const form = formBySlug(String(req.query.slug || ''));
  if (!form || form.status !== 'published') throw new ApiError(404, 'not_found', 'Form not found or not accepting responses');
  if (rateLimited(`upload:${ipHash(req)}`, 20, 60_000)) throw new ApiError(429, 'rate_limited', 'Too many uploads, please wait a minute');
  const field = currentSchema(form).fields.find(f => f.id === req.query.field && f.type === 'file');
  if (!field) throw new ApiError(400, 'bad_request', 'Unknown file field');
  const name = decodeURIComponent(String(req.get('x-filename') || 'upload')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 150);
  const ext = (name.split('.').pop() || '').toLowerCase();
  const accept = field.accept || DEFAULT_ACCEPT;
  if (!accept.includes(ext)) throw new ApiError(415, 'file_type', `Allowed file types: ${accept.join(', ')}`);
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const maxBytes = (field.max_mb ?? 10) * 1024 * 1024;
  if (!buf.length) throw new ApiError(400, 'bad_request', 'Empty file');
  if (buf.length > maxBytes) throw new ApiError(413, 'file_too_large', `File must be at most ${field.max_mb ?? 10} MB`);
  if (ext === 'pdf' && buf.subarray(0, 4).toString() !== '%PDF') throw new ApiError(415, 'file_type', 'File content is not a PDF');
  // P0 follow-up: virus scan (e.g. ClamAV) before the file is attached.
  const id = newId('file');
  fs.writeFileSync(path.join(DATA_DIR, 'uploads', id), buf);
  db.prepare('INSERT INTO files (id, form_id, field_id, storage_key, original_name, size, mime_type, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, form.id, field.id, id, name, buf.length, MIME_BY_EXT[ext] || 'application/octet-stream', now());
  res.status(201).json({ file_id: id, name, size: buf.length });
});

pub.get('/exports/:token', (req, res) => {
  const [payload, sig] = String(req.params.token).split('.');
  if (!payload || !sig || !safeEqual(sig, hmac(`export:${payload}`))) throw new ApiError(403, 'forbidden', 'Invalid export link');
  const { f, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
  if (Date.now() > exp) throw new ApiError(410, 'expired', 'Export link expired; ask for a new one');
  const form = db.prepare('SELECT * FROM forms WHERE id = ?').get(f);
  if (!form) throw new ApiError(404, 'not_found', 'Form not found');
  res.type('text/csv').attachment(`${form.slug}.csv`).send(buildCsv(form));
});

// ---------- Server-rendered public form page ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fieldHtml(f) {
  const req = f.required ? ' required aria-required="true"' : '';
  const desc = `aria-describedby="${f.help ? `help-${f.id} ` : ''}err-${f.id}"`;
  const common = `id="f-${f.id}" name="${f.id}" ${desc}${req}${f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : ''}`;
  const star = f.required ? ' <span class="req" aria-hidden="true">*</span>' : '';
  const label = `<label for="f-${f.id}">${esc(f.label)}${star}</label>`;
  const legend = `<legend>${esc(f.label)}${star}</legend>`;
  const help = f.help ? `<p class="help" id="help-${f.id}">${esc(f.help)}</p>` : '';
  const err = `<p class="err" id="err-${f.id}" aria-live="polite"></p>`;
  const len = `${f.min != null ? ` minlength="${f.min}"` : ''}${f.max != null ? ` maxlength="${f.max}"` : ''}`;
  const pat = f.pattern ? ` pattern="${esc(f.pattern)}"` : '';
  let input;
  switch (f.type) {
    case 'short_text': input = `<input type="text" ${common}${len}${pat}>`; break;
    case 'long_text': input = `<textarea rows="4" ${common}${len}></textarea>`; break;
    case 'email': input = `<input type="email" autocomplete="email" ${common}>`; break;
    case 'phone': input = `<input type="tel" autocomplete="tel" ${common}${pat}>`; break;
    case 'number': input = `<input type="number" step="any" inputmode="decimal" ${common}${f.min != null ? ` min="${f.min}"` : ''}${f.max != null ? ` max="${f.max}"` : ''}>`; break;
    case 'date': input = `<input type="date" ${common}>`; break;
    case 'dropdown': input = `<select ${common}><option value="">Select…</option>${f.options.map(o => `<option>${esc(o)}</option>`).join('')}</select>`; break;
    case 'file': input = `<input type="file" accept="${(f.accept || DEFAULT_ACCEPT).map(e => '.' + e).join(',')}" ${common}><p class="help">Max ${f.max_mb ?? 10} MB · ${(f.accept || DEFAULT_ACCEPT).join(', ')}</p>`; break;
    case 'checkbox':
      if (!f.options) return `<div class="field check" data-field="${f.id}"><label><input type="checkbox" ${common}> ${esc(f.label)}${star}</label>${help}${err}</div>`;
    // fallthrough for multi-select checkbox, radio, rating: fieldset of choices
    case 'radio': case 'rating': {
      const type = f.type === 'checkbox' ? 'checkbox' : 'radio';
      const opts = f.type === 'rating' ? [...Array(f.max ?? 5)].map((_, i) => String(i + 1)) : f.options;
      const items = opts.map((o, i) => `<label class="opt"><input type="${type}" name="${f.id}" value="${esc(o)}"${type === 'radio' && f.required && i === 0 ? ' required' : ''}> <span>${esc(o)}</span></label>`).join('');
      return `<fieldset class="field ${f.type}" data-field="${f.id}" ${desc}>${legend}${help}<div class="opts">${items}</div>${err}</fieldset>`;
    }
  }
  return `<div class="field" data-field="${f.id}">${label}${help}${input}${err}</div>`;
}

function page({ title, body, color, nonce, script = '' }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
:root{--accent:${/^#[0-9a-f]{3,8}$/i.test(color) ? color : '#4f46e5'};--bg:#f6f7fb;--card:#fff;--text:#1a1d29;--muted:#5d6475;--border:#d7dbe6;--err:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#0f1117;--card:#181b24;--text:#eceef4;--muted:#a3a9b8;--border:#2e3342;--err:#ff7a6e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 16px 64px}.card{background:var(--card);border:1px solid var(--border);border-top:6px solid var(--accent);border-radius:12px;padding:28px 24px}
h1{margin:0 0 8px;font-size:1.6rem;line-height:1.25}.desc{color:var(--muted);margin:0 0 24px;white-space:pre-line}
.field{margin:0 0 22px;border:0;padding:0;min-width:0}label,legend{display:block;font-weight:600;margin-bottom:6px;padding:0}.req{color:var(--err)}
input:not([type=checkbox]):not([type=radio]),textarea,select{width:100%;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px 12px}
input:focus-visible,textarea:focus-visible,select:focus-visible,button:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.help{color:var(--muted);font-size:.875rem;margin:-2px 0 8px}.err{color:var(--err);font-size:.875rem;margin:6px 0 0;min-height:0}.err:empty{display:none}
.opts{display:flex;flex-direction:column;gap:8px}.rating .opts{flex-direction:row;flex-wrap:wrap}.opt{font-weight:400;display:flex;gap:8px;align-items:center;margin:0}
.rating .opt{border:1px solid var(--border);border-radius:8px;padding:6px 12px}.check label{font-weight:400;display:flex;gap:8px;align-items:flex-start}
input[type=checkbox],input[type=radio]{width:18px;height:18px;accent-color:var(--accent);flex:none}
button{font:inherit;font-weight:600;background:var(--accent);color:#fff;border:0;border-radius:8px;padding:12px 22px;cursor:pointer}button:disabled{opacity:.6;cursor:wait}
.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}.banner{background:#fff4ce;color:#5c4400;border-radius:8px;padding:8px 12px;margin-bottom:16px;font-size:.9rem}
.status{margin-top:12px;color:var(--err)}.done{font-size:1.15rem;padding:24px 0}.foot{text-align:center;color:var(--muted);font-size:.8rem;margin-top:16px}
</style></head><body><main>${body}<p class="foot">Powered by FormChat</p></main>${script ? `<script nonce="${nonce}">${script}</script>` : ''}</body></html>`;
}

const CLIENT_JS = `
const form=document.getElementById('fc-form'),btn=form.querySelector('button[type=submit]'),st=document.getElementById('fc-status'),started=Date.now();
const idem=(crypto.randomUUID&&crypto.randomUUID())||String(Math.random());
const showErr=(id,m)=>{const e=document.getElementById('err-'+id);if(e){e.textContent=m;const i=document.getElementById('f-'+id);if(i)i.setAttribute('aria-invalid','true');}};
form.addEventListener('submit',async ev=>{ev.preventDefault();form.querySelectorAll('.err').forEach(e=>e.textContent='');form.querySelectorAll('[aria-invalid]').forEach(e=>e.removeAttribute('aria-invalid'));st.textContent='';
 if(!form.checkValidity()){form.reportValidity();return;} if(PREVIEW){st.textContent='Preview only: publish the form to accept responses.';return;}
 btn.disabled=true;btn.textContent='Submitting…';
 try{const answers={};
  for(const f of FIELDS){
   if(f.type==='file'){const ids=[];for(const file of form.elements[f.id].files){
     const r=await fetch('/api/v1/public/uploads?slug='+encodeURIComponent(SLUG)+'&field='+encodeURIComponent(f.id),{method:'POST',headers:{'content-type':file.type||'application/octet-stream','x-filename':encodeURIComponent(file.name)},body:file});
     const j=await r.json();if(!r.ok)throw{field:f.id,message:j.message};ids.push(j.file_id);} if(ids.length)answers[f.id]=ids;}
   else if(f.type==='checkbox'&&f.options)answers[f.id]=[...form.querySelectorAll('input[name="'+f.id+'"]:checked')].map(i=>i.value);
   else if(f.type==='checkbox')answers[f.id]=form.elements[f.id].checked;
   else if(f.type==='radio'||f.type==='rating'){const c=form.querySelector('input[name="'+f.id+'"]:checked');if(c)answers[f.id]=f.type==='rating'?Number(c.value):c.value;}
   else{const v=form.elements[f.id].value.trim();if(v!=='')answers[f.id]=f.type==='number'?Number(v):v;}}
  const r=await fetch('/api/v1/public/forms/'+encodeURIComponent(SLUG)+'/submit',{method:'POST',headers:{'content-type':'application/json','idempotency-key':idem},body:JSON.stringify({answers,_hp:form.elements._hp.value,duration_ms:Date.now()-started})});
  const j=await r.json();
  if(!r.ok){if(j.details&&typeof j.details==='object')for(const[k,m]of Object.entries(j.details))showErr(k,m);throw{message:j.message};}
  const d=document.createElement('div');d.className='done';d.setAttribute('role','status');d.textContent=j.confirmation_message;form.replaceWith(d);d.focus&&d.focus();
 }catch(e){if(e&&e.field)showErr(e.field,e.message);st.textContent=(e&&e.message)||'Something went wrong. Please try again.';btn.disabled=false;btn.textContent='Submit';}
});`;

export const pages = express.Router();
pages.get('/f/:slug', (req, res) => {
  const form = formBySlug(req.params.slug);
  const ws = form && db.prepare('SELECT branding FROM workspaces WHERE id = ?').get(form.workspace_id);
  const color = ws ? JSON.parse(ws.branding).color : undefined;
  const preview = !!(form && req.query.preview && safeEqual(String(req.query.preview), previewToken(form)));
  const nonce = crypto.randomBytes(16).toString('base64');
  res.set('Content-Security-Policy', `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors *`);
  if (!form || form.status === 'archived' || (form.status === 'draft' && !preview)) {
    return res.status(404).send(page({ title: 'Form not found', color, body: '<div class="card"><h1>Form not found</h1><p class="desc">This link may be wrong or the form was removed.</p></div>' }));
  }
  const s = currentSchema(form);
  if (form.status === 'closed' && !preview) {
    return res.send(page({ title: s.title, color, body: `<div class="card"><h1>${esc(s.title)}</h1><p class="desc">This form is closed and no longer accepting responses.</p></div>` }));
  }
  const banner = preview ? `<div class="banner" role="note">Preview (${esc(form.status)}). Submissions are disabled until the form is published.</div>` : '';
  const body = `<div class="card">${banner}<h1>${esc(s.title)}</h1>${s.description ? `<p class="desc">${esc(s.description)}</p>` : ''}
<form id="fc-form" novalidate>${s.fields.map(fieldHtml).join('')}
<div class="hp" aria-hidden="true"><label>Leave this empty<input name="_hp" tabindex="-1" autocomplete="off"></label></div>
<button type="submit">Submit</button><p class="status" id="fc-status" role="alert"></p></form></div>`;
  const data = JSON.stringify({ FIELDS: s.fields, SLUG: form.slug, PREVIEW: preview && form.status !== 'published' }).replace(/</g, '\\u003c');
  res.send(page({ title: s.title, color, nonce, body, script: `const {FIELDS,SLUG,PREVIEW}=${data};${CLIENT_JS}` }));
});
