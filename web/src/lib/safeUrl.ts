/** Only these link schemes are rendered as links. Everything else becomes plain text. */
const ALLOWED = new Set(['http:', 'https:', 'mailto:']);

export function safeUrl(raw: string): string {
  const url = raw.trim();
  if (url.startsWith('#')) return url;
  // Strip characters browsers ignore inside schemes ("java\tscript:") before checking.
  const cleaned = url.replace(/[\u0000-\u001f\u007f\s]/g, '');
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned);
  if (!m) return ''; // relative or protocol-relative: could point at the hub itself
  if (!ALLOWED.has(m[1].toLowerCase() + ':')) return '';
  try {
    const u = new URL(cleaned);
    return ALLOWED.has(u.protocol) ? u.href : '';
  } catch {
    return '';
  }
}
