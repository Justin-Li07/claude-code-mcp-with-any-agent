// Sign-in from the link the hub opens: http://127.0.0.1:<port>/#signin=<single-use code>
// (docs/PROTOCOL.md, "Phase 2 interface details"). The code is taken out of the address bar
// before the hash router reads it, sent once to POST /api/session, and never logged, stored or
// put in any state object.

/** The fragment parameter that carries the code. */
export const SIGN_IN_PARAM = 'signin';

/** The parts of `window` this needs, so tests can pass their own. */
export interface LocationLike {
  location: { pathname: string; search: string; hash: string };
  history: { state: unknown; replaceState: (data: unknown, unused: string, url?: string | null) => void };
}

const HAS_PARAM = new RegExp(`(^|[?&])${SIGN_IN_PARAM}=`);

/** Whether a fragment carries a sign-in code (without reading it). */
export function hasSignInCode(hash: string): boolean {
  return HAS_PARAM.test(hash.replace(/^#/, ''));
}

/**
 * Remove a `signin` parameter from the URL fragment and return its value, or null if there is none.
 * Accepts `#signin=X` (the hub's link), `#/?signin=X` and `#/room/abc?signin=X`; any other fragment
 * is kept as it was. The address bar is rewritten at once with replaceState, so the code never
 * enters history. An empty code is returned as '' (and still removed), so the caller can report a bad link.
 */
export function takeSignInCode(win: LocationLike = window): string | null {
  const raw = win.location.hash.replace(/^#/, '');
  if (!HAS_PARAM.test(raw)) return null;
  const q = raw.indexOf('?');
  let path: string;
  let query: string;
  if (q !== -1) {
    path = raw.slice(0, q);
    query = raw.slice(q + 1);
  } else if (raw.startsWith('/')) {
    // An odd shape such as "#/x&signin=y": drop the whole fragment rather than risk leaving the code.
    path = '';
    query = `${SIGN_IN_PARAM}=` + (new URLSearchParams(raw.slice(raw.indexOf('&') + 1)).get(SIGN_IN_PARAM) ?? '');
  } else {
    path = '';
    query = raw;
  }
  const params = new URLSearchParams(query);
  const code = params.get(SIGN_IN_PARAM) ?? '';
  params.delete(SIGN_IN_PARAM);
  const rest = params.toString();
  const hash = path + (rest ? '?' + rest : '');
  const url = win.location.pathname + win.location.search + (hash ? '#' + hash : '');
  win.history.replaceState(win.history.state, '', url);
  return code;
}
