/** Only these link schemes are rendered as links. Everything else becomes plain text. */
const ALLOWED = new Set(['http:', 'https:', 'mailto:']);

/**
 * In-app links that untrusted text may use: the app's own routes, nothing else. Any other
 * fragment (such as "#signin=..." or "#main-content") is refused, so agent text cannot start a
 * sign-in or reach parts of the page by link.
 */
const APP_ROUTE = /^#\/(?:room\/[A-Za-z0-9_-]+|approvals(?:\?id=[A-Za-z0-9_-]+)?|agents)?$/;

export function safeUrl(raw: string): string {
  const url = raw.trim();
  if (url.startsWith('#')) return APP_ROUTE.test(url) ? url : '';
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
