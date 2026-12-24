import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeWebSocket } from '../test/fakes';
import { LiveSocket } from '../state/liveSocket';
import { CLOSE_SIGNED_OUT } from './types';
import { ApiError, createApi } from './client';
import { browserSession, memorySession, SESSION_STORAGE_KEY, WS_PROTOCOL, WS_SESSION_PREFIX, wsProtocols } from './session';

const T1 = 'aaaaaaaaaaaaaaaaaaaaaaaa-1';
const T2 = 'bbbbbbbbbbbbbbbbbbbbbbbb-2';

afterEach(() => {
  localStorage.clear();
});

function jsonResponse(status: number, body: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('browserSession (localStorage)', () => {
  it('keeps only well-formed tokens, under one key', () => {
    const s = browserSession();
    expect(s.get()).toBeNull();
    expect(s.set('not a token <script>')).toBe(false);
    expect(s.set(T1)).toBe(true);
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBe(T1);
    // A damaged entry counts as no session.
    localStorage.setItem(SESSION_STORAGE_KEY, 'x y');
    expect(s.get()).toBeNull();
  });

  it('clear(ifToken) removes only that token', () => {
    const s = browserSession();
    s.set(T2);
    expect(s.clear(T1)).toBe(false);
    expect(s.get()).toBe(T2);
    expect(s.clear(T2)).toBe(true);
    expect(s.get()).toBeNull();
  });

  it('reports changes from other tabs through the storage event', () => {
    const s = browserSession();
    const seen: (string | null)[] = [];
    const off = s.onOtherTab((t) => seen.push(t));
    localStorage.setItem(SESSION_STORAGE_KEY, T1);
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY }));
    localStorage.removeItem(SESSION_STORAGE_KEY);
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'something-else' }));
    off();
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY }));
    expect(seen).toEqual([T1, null]);
  });

  it('falls back to memory when localStorage cannot be used', () => {
    const s = browserSession(null);
    expect(s.set(T1)).toBe(true);
    expect(s.get()).toBe(T1);
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
  });
});

describe('the client sends the token from one place', () => {
  it('Bearer on every call except health and POST /session; no cookies; never in the URL', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const session = memorySession();
    const api = createApi({
      session,
      fetch: async (url, init = {}) => {
        calls.push({ url, init });
        if (url.endsWith('/api/session') && init.method === 'POST') return jsonResponse(200, { sessionToken: T1 });
        if (url.endsWith('/api/health')) return jsonResponse(200, { ok: true, version: 't' });
        return jsonResponse(200, []);
      },
    });
    await api.signIn('code-123');
    expect(session.get()).toBe(T1);
    await api.health();
    await api.rooms();
    await api.notes('room_1');
    const auth = (i: number) => new Headers(calls[i].init.headers).get('authorization');
    expect(auth(0)).toBeNull();
    expect(auth(1)).toBeNull();
    expect(auth(2)).toBe(`Bearer ${T1}`);
    expect(auth(3)).toBe(`Bearer ${T1}`);
    for (const c of calls) {
      expect(c.init.credentials).toBe('omit');
      expect(c.url).not.toContain(T1);
    }
  });

  it('refuses a malformed token from the hub and keeps nothing', async () => {
    const session = memorySession();
    const api = createApi({ session, fetch: async () => jsonResponse(200, { sessionToken: 'bad token"><img>' }) });
    await expect(api.signIn('c')).rejects.toMatchObject({ code: 'bad_session' });
    expect(session.get()).toBeNull();
  });

  it('a 401 removes the token it was sent with and reports the sign-out once', async () => {
    const session = memorySession(T1);
    const onSignedOut = vi.fn();
    const api = createApi({ session, onSignedOut, fetch: async () => jsonResponse(401, { error: { code: 'not_signed_in', message: 'no' } }) });
    const err = await api.rooms().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(session.get()).toBeNull();
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    // The error never carries the token.
    expect(JSON.stringify({ m: err.message, c: err.code })).not.toContain(T1);
  });

  it('a late 401 from an older token leaves the newer token and the screen alone', async () => {
    const session = memorySession(T1);
    const onSignedOut = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const api = createApi({
      session,
      onSignedOut,
      fetch: async () => {
        await gate;
        return jsonResponse(401, { error: { code: 'not_signed_in', message: 'no' } });
      },
    });
    const late = api.rooms().catch(() => null);
    session.set(T2); // signed in again meanwhile, here or in another tab
    release();
    await late;
    expect(session.get()).toBe(T2);
    expect(onSignedOut).not.toHaveBeenCalled();
  });

  it('sign-out removes the token even if the hub cannot be reached', async () => {
    const session = memorySession(T1);
    const api = createApi({ session, fetch: async () => Promise.reject(new Error('down')) });
    await expect(api.signOut()).rejects.toMatchObject({ code: 'network' });
    expect(session.get()).toBeNull();
  });
});

describe('the socket offers the session as a subprotocol', () => {
  function sock(session = memorySession(T1)) {
    FakeWebSocket.reset();
    const onSignedOut = vi.fn();
    const s = new LiveSocket({
      url: 'ws://hub/ws',
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      session,
      onOpen: async () => {},
      onEvent: () => false,
      onStatus: () => {},
      onSignedOut,
      delays: [1],
    });
    s.start();
    return { s, session, onSignedOut };
  }

  it('offers hub.v1 and hub-session.<token>, and only hub.v1 without a session', () => {
    sock();
    expect(FakeWebSocket.last().protocols).toEqual([WS_PROTOCOL, WS_SESSION_PREFIX + T1]);
    expect(FakeWebSocket.last().url).not.toContain(T1);
    sock(memorySession());
    expect(FakeWebSocket.last().protocols).toEqual([WS_PROTOCOL]);
    expect(wsProtocols(null)).toEqual([WS_PROTOCOL]);
  });

  it('4401 removes the token it used and stops', () => {
    const { session, onSignedOut } = sock();
    FakeWebSocket.last().serverClose(CLOSE_SIGNED_OUT);
    expect(session.get()).toBeNull();
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });

  it('4401 for an older token reconnects with the newer one instead of signing out', () => {
    const { session, onSignedOut } = sock();
    const first = FakeWebSocket.last();
    session.set(T2);
    first.serverClose(CLOSE_SIGNED_OUT);
    expect(session.get()).toBe(T2);
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(FakeWebSocket.last()).not.toBe(first);
    expect(FakeWebSocket.last().protocols).toEqual([WS_PROTOCOL, WS_SESSION_PREFIX + T2]);
  });
});
