// Shared form helpers used by the private API, public API and page renderer.
import { db, hmac, now } from './db.js';
import { BASE_URL } from './config.js';

export const currentSchema = form =>
  JSON.parse(db.prepare('SELECT schema FROM form_versions WHERE form_id = ? AND version = ?').get(form.id, form.current_version).schema);

export const responseCount = formId => db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE form_id = ?').get(formId).n;

export const previewToken = form => hmac(`preview:${form.id}`);

export function formView(form, { withSchema = false } = {}) {
  const view = {
    id: form.id,
    title: form.title,
    status: form.status,
    version: form.current_version,
    source: form.source,
    response_count: responseCount(form.id),
    public_url: `${BASE_URL}/f/${form.slug}`,
    preview_url: `${BASE_URL}/f/${form.slug}?preview=${previewToken(form)}`,
    created_at: form.created_at,
    updated_at: form.updated_at,
  };
  if (form.status !== 'published') view.public_url = null;
  if (withSchema) view.schema = currentSchema(form);
  return view;
}

// Applies close_at / close_after; returns the (possibly updated) form.
export function enforceAutoClose(form) {
  if (form.status !== 'published') return form;
  const settings = JSON.parse(form.settings || '{}');
  const expired = settings.close_at && Date.parse(settings.close_at) <= Date.now();
  const full = settings.close_after && responseCount(form.id) >= settings.close_after;
  if (!expired && !full) return form;
  db.prepare("UPDATE forms SET status = 'closed', updated_at = ? WHERE id = ?").run(now(), form.id);
  return { ...form, status: 'closed' };
}

// Very small fixed-window rate limiter (in-memory; use Redis in production).
const buckets = new Map();
export function rateLimited(key, limit, windowMs) {
  const t = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset <= t) { b = { count: 0, reset: t + windowMs }; buckets.set(key, b); }
  b.count += 1;
  if (buckets.size > 50000) for (const [k, v] of buckets) if (v.reset <= t) buckets.delete(k);
  return b.count > limit;
}
