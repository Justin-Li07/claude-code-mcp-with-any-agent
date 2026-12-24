// Sign-in from the link the hub opens: http://127.0.0.1:4317/#code=<single-use code>.
// The code is taken out of the address bar before the hash router reads it, sent once to
// POST /api/session, and never logged, stored or put in any state object.

/** The parts of `window` this needs, so tests can pass their own. */
export interface LocationLike {
  location: { pathname: string; search: string; hash: string };
  history: { state: unknown; replaceState: (data: unknown, unused: string, url?: string | null) => void };
}

/**
 * Remove a `code` parameter from the URL fragment and return its value, or null if there is none.
 * Accepts `#code=X`, `#/?code=X` and `#/room/abc?code=X`; any other fragment is kept as it was.
 * The address bar is rewritten at once with replaceState, so the code never enters history.
 * An empty code is returned as '' (and still removed), so the caller can report a bad link.
 */
export function takeSignInCode(win: LocationLike = window): string | null {
  const raw = win.location.hash.replace(/^#/, '');
  if (!/(^|[?&])code=/.test(raw)) return null;
  const q = raw.indexOf('?');
  let path: string;
  let query: string;
  if (q !== -1) {
    path = raw.slice(0, q);
    query = raw.slice(q + 1);
  } else if (raw.startsWith('/')) {
    // An odd shape such as "#/x&code=y": drop the whole fragment rather than risk leaving the code.
    path = '';
    query = 'code=' + (new URLSearchParams(raw.slice(raw.indexOf('&') + 1)).get('code') ?? '');
  } else {
    path = '';
    query = raw;
  }
  const params = new URLSearchParams(query);
  const code = params.get('code') ?? '';
  params.delete('code');
  const rest = params.toString();
  const hash = path + (rest ? '?' + rest : '');
  const url = win.location.pathname + win.location.search + (hash ? '#' + hash : '');
  win.history.replaceState(win.history.state, '', url);
  return code;
}
