/** helpers کوچک محدودسازی عددی از env (بدون import حلقه‌ای به finder). */
export function clampEnvInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export { bumpMany } from './db.js';
