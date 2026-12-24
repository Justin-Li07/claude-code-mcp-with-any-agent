// The owner's browser session (docs/PROTOCOL.md, "Sign-in"). POST /api/session returns a session
// token. It is kept in localStorage only, so every tab of this origin shares it, and it is never
// put in a URL, the DOM, a log, an error or app state. Every /api call except health sends it as
// `Authorization: Bearer <token>`, and every WebSocket offers it as the subprotocol
// `hub-session.<token>` next to `hub.v1`. The hub keeps sessions in memory, so a restart ends them.
//
// This module is the only place that reads or writes the token.

export const SESSION_STORAGE_KEY = 'tessera.session';
/** The WebSocket subprotocol the hub answers with. */
export const WS_PROTOCOL = 'hub.v1';
export const WS_SESSION_PREFIX = 'hub-session.';

/**
 * A token must be usable as a subprotocol and a header value: the hub makes base64url tokens.
 * Anything else is treated as no session, so a damaged entry cannot break requests.
 */
const TOKEN_RE = /^[A-Za-z0-9_-]{16,512}$/;

export function isValidToken(t: unknown): t is string {
  return typeof t === 'string' && TOKEN_RE.test(t);
}

export interface SessionStore {
  /** The current token, or null. */
  get(): string | null;
  /** Keep a token from POST /api/session. Returns false (and keeps nothing) for a malformed one. */
  set(token: string): boolean;
  /**
   * Remove the token. With `ifToken`, only when the stored token is still that one, so a late 401
   * from an old token cannot remove a newer session. Returns true if something was removed.
   */
  clear(ifToken?: string | null): boolean;
  /** Changes made by other tabs (the storage event). Returns an unsubscribe function. */
  onOtherTab(cb: (token: string | null) => void): () => void;
}

/** Subprotocols for a WebSocket: the hub's own, plus the session when there is one. */
export function wsProtocols(token: string | null): string[] {
  return token ? [WS_PROTOCOL, WS_SESSION_PREFIX + token] : [WS_PROTOCOL];
}

/** Bearer header for a request, or none. */
export function authHeader(token: string | null): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

/** The session in localStorage, shared by every tab of this origin. */
export function browserSession(storage: StorageLike | null = safeLocalStorage(), win: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): SessionStore {
  if (!storage) return memorySession();
  const read = (): string | null => {
    try {
      const v = storage.getItem(SESSION_STORAGE_KEY);
      return isValidToken(v) ? v : null;
    } catch {
      return null;
    }
  };
  return {
    get: read,
    set(token) {
      if (!isValidToken(token)) return false;
      try {
        storage.setItem(SESSION_STORAGE_KEY, token);
        return true;
      } catch {
        return false;
      }
    },
    clear(ifToken) {
      const current = read();
      if (ifToken !== undefined && current !== ifToken) return false;
      try {
        storage.removeItem(SESSION_STORAGE_KEY);
      } catch {
        // nothing to do
      }
      return current !== null;
    },
    onOtherTab(cb) {
      const on = (e: StorageEvent) => {
        // key null: the other tab cleared all storage for this origin.
        if (e.key === SESSION_STORAGE_KEY || e.key === null) cb(read());
      };
      win.addEventListener('storage', on as EventListener);
      return () => win.removeEventListener('storage', on as EventListener);
    },
  };
}

/** A session held in memory only: tests, and browsers without usable localStorage. */
export function memorySession(initial: string | null = null): SessionStore & { emitOtherTab(token: string | null): void } {
  let token = isValidToken(initial) ? initial : null;
  const listeners = new Set<(t: string | null) => void>();
  return {
    get: () => token,
    set(t) {
      if (!isValidToken(t)) return false;
      token = t;
      return true;
    },
    clear(ifToken) {
      if (ifToken !== undefined && token !== ifToken) return false;
      const had = token !== null;
      token = null;
      return had;
    },
    onOtherTab(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    /** Tests: act as if another tab changed the token. */
    emitOtherTab(t) {
      token = isValidToken(t) ? t : null;
      for (const cb of listeners) cb(token);
    },
  };
}

function safeLocalStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
