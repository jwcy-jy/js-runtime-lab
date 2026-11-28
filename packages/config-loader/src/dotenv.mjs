// Minimal .env reader (no dependency).
//
// Rules, matching what most dotenv implementations accept:
//   - blank lines and lines starting with # are ignored
//   - an optional `export ` prefix is stripped
//   - KEY=VALUE, key must look like an identifier
//   - single or double quotes around the value are removed
//   - a trailing ` # comment` is stripped only for unquoted values
//   - real environment variables win unless { override: true } is passed,
//     so CI / shell exports still have the final say

import { readFileSync, existsSync } from 'node:fs';

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parse .env text into a plain object. Never touches process.env. */
export function parseDotEnv(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();

    const eq = line.indexOf('=');
    if (eq <= 0) continue;

    const key = line.slice(0, eq).trim();
    if (!KEY_RE.test(key)) continue;

    let value = line.slice(eq + 1).trim();
    const first = value[0];
    const isQuoted = (first === '"' || first === "'") && value.length > 1 && value[value.length - 1] === first;
    if (isQuoted) {
      value = value.slice(1, -1);
    } else {
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    if (first === '"') value = value.replace(/\\n/g, '\n').replace(/\\t/g, '\t');

    out[key] = value;
  }
  return out;
}

/**
 * Load a .env file into process.env.
 * Returns a report instead of throwing when the file is absent, so a fresh
 * clone with no .env still works.
 */
export function loadDotEnv(file, { override = false } = {}) {
  if (!file || !existsSync(file)) return { file: file || '', found: false, applied: 0, kept: 0, keys: [] };
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return { file, found: true, applied: 0, kept: 0, keys: [], error: String(err && err.message) };
  }
  const vars = parseDotEnv(text);
  let applied = 0;
  let kept = 0;
  for (const [key, value] of Object.entries(vars)) {
    const taken = process.env[key] !== undefined && process.env[key] !== '';
    if (taken && !override) { kept++; continue; }
    process.env[key] = value;
    applied++;
  }
  return { file, found: true, applied, kept, keys: Object.keys(vars) };
}

/** Read one variable with a default, without leaking the value into logs. */
export function getEnv(name, fallback = '') {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

/** Require a variable; throws a readable error naming the .env key that is missing. */
export function requireEnv(name, hint = '') {
  const v = process.env[name];
  if (v === undefined || v === '') {
    throw new Error('[js-runtime-lab] missing env ' + name + (hint ? ' — ' + hint : '')
      + ' (set it in .env, see .env.example)');
  }
  return v;
}

/** Mask a secret for logs: keeps at most the last 4 characters. */
export function maskSecret(value) {
  const s = String(value || '');
  if (!s) return '';
  if (s.length <= 8) return '***';
  return '***' + s.slice(-4);
}
