// Makes text from an agent's CLI safe to keep and show: no secrets, no control characters, short.
import path from 'node:path';
import { showInvisible } from '../../names.js';
import { SECRET_PATTERNS } from '../../teams/sharing.js';

export const MAX_DETAIL = 500;
export const MAX_PATH = 300;
/** Longer text is cut before the checks, so a huge command cannot slow the hub down. */
const MAX_RAW = 4_000;
export const HIDDEN = '[hidden]';
export const OUTSIDE = 'a file outside this project';

const SECRET_WORD = '(?:api|access|auth|client|private|secret|session)?[_-]?(?:key|token|secret|password|passwd|passphrase|pwd|credentials?|cookie|authorization)';
const VALUE = `(?:"[^"]*"?|'[^']*'?|[^\\s"';&|,)}]+)`;

const RULES: [RegExp, string][] = [
  // Authorization: Bearer abc, Basic abc
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${HIDDEN}`],
  // user:password@ and token@ in an address
  [/(:\/\/)[^\s/@'"]{1,500}@/g, `$1${HIDDEN}@`],
  // NAME_TOKEN=value, "password": "value", $env:API_KEY = 'value', X-Api-Key: value
  [new RegExp(`(${SECRET_WORD}[A-Za-z0-9_]{0,20}["']?\\s{0,3}[=:]\\s{0,3})${VALUE}`, 'gi'), `$1${HIDDEN}`],
  // --password value, --api-key=value
  [new RegExp(`(--?[A-Za-z0-9-]{0,30}${SECRET_WORD}[\\s=]{1,3})${VALUE}`, 'gi'), `$1${HIDDEN}`],
];

/** Long strings of letters in both cases and digits are more likely a key than a word. */
const LONG = /[A-Za-z0-9_-]{40,}/g;
const looksRandom = (s: string) => /[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s);

const SECRET_NAME = /key|token|secret|passw|pwd|credential|cookie|auth/i;

/** Values of environment variables whose names say they are secret. */
export function secretEnvValues(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([k, v]) => SECRET_NAME.test(k) && !!v && v.length >= 8)
    .map(([, v]) => v!)
    .sort((a, b) => b.length - a.length);
}

function redact(text: string, known: readonly string[]): string {
  let t = text;
  for (const k of known) if (k.length >= 8) t = t.split(k).join(HIDDEN);
  if (/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY/.test(t)) return HIDDEN;
  for (const p of SECRET_PATTERNS) t = t.replace(new RegExp(p.source, p.flags.includes('g') ? p.flags : p.flags + 'g'), HIDDEN);
  for (const [re, to] of RULES) t = t.replace(re, to);
  return t.replace(LONG, (s) => (looksRandom(s) ? HIDDEN : s));
}

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text;
}

/** One safe line, or null when nothing is left. `known` are secrets to remove wherever they appear. */
export function cleanDetail(raw: unknown, known: readonly string[] = [], max = MAX_DETAIL): string | null {
  if (typeof raw !== 'string') return null;
  let t = raw;
  if (t.length > MAX_RAW) {
    // Drop the last, possibly half, word: half a key would not be recognised.
    t = t.slice(0, MAX_RAW).replace(/\S+$/, '');
    if (!t.trim()) return '…';
    t += '…';
  }
  // Removed before the checks, so that a key split by such a character is still recognised.
  // eslint-disable-next-line no-control-regex
  t = t.replace(/[\t\n\r\v\f\u0085\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  t = redact(t, known);
  t = showInvisible(t).replace(/ {2,}/g, ' ').trim();
  return t ? cut(t, max) : null;
}

/** An address without its user, query and fragment, which can hold secrets. */
export function cleanUrl(raw: unknown, known: readonly string[] = []): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return `${u.protocol}…`;
    return cleanDetail(u.origin + u.pathname, known);
  } catch {
    return cleanDetail(raw.replace(/[?#].*$/s, ''), known);
  }
}

/**
 * A path relative to the turn's folder, with `/`; null when it is outside, or not a path. Only the
 * text is compared: nothing is opened, so this says what the agent named, not what is on the disk.
 */
export function relativePath(raw: unknown, cwd: string, known: readonly string[] = []): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const rel = path.relative(cwd, path.resolve(cwd, raw));
  if (rel === '') return '.';
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return cleanDetail(rel.split(path.sep).join('/'), known, MAX_PATH);
}
